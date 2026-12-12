import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";

import { DEFAULT_READ_ALOUD_SETTINGS } from "./readAloud.ts";
import { type CommandId, ProjectId } from "./baseSchemas.ts";
import {
  ProviderDriverKind,
  ProviderInstanceEnvironment,
  ProviderInstanceId,
} from "./providerInstance.ts";
import {
  ClientSettingsPatch,
  ClientSettingsSchema,
  ClaudeSettings,
  DEFAULT_CLIENT_SETTINGS,
  DEFAULT_SERVER_SETTINGS,
  DEFAULT_UNIFIED_SETTINGS,
  LegacyClientSettings,
  requiredScopesForProjectMutation,
  requiredScopesForServerSettingsPatch,
  resolveIdleCompaction,
  resolveProjectProviderInstanceEnabled,
  resolveProviderInstanceEnabled,
  StorageCleanupReport,
  ServerSettings,
  ServerSettingsPatch,
  splitStoredClientSettings,
  StoredClientSettingsSchema,
  withIdleCompaction,
} from "./settings.ts";

const decodeClientSettings = Schema.decodeUnknownSync(ClientSettingsSchema);
const encodeClientSettings = Schema.encodeSync(ClientSettingsSchema);
const decodeLegacyClientSettings = Schema.decodeUnknownSync(LegacyClientSettings);
const decodeStoredClientSettings = Schema.decodeUnknownSync(StoredClientSettingsSchema);
const encodeStoredClientSettings = Schema.encodeSync(StoredClientSettingsSchema);
const decodeServerSettings = Schema.decodeUnknownSync(ServerSettings);
const encodeProviderInstanceEnvironment = Schema.encodeSync(ProviderInstanceEnvironment);
const decodeProviderInstanceEnvironment = Schema.decodeSync(ProviderInstanceEnvironment);
// The environment variable shape builds released before secret references decode.
const decodeStringOnlyEnvironment = Schema.decodeUnknownSync(
  Schema.Array(
    Schema.Struct({ name: Schema.String, value: Schema.String, sensitive: Schema.Boolean }),
  ),
);
const decodeServerSettingsPatch = Schema.decodeUnknownSync(ServerSettingsPatch);
const encodeServerSettings = Schema.encodeSync(ServerSettings);
const encodeServerSettingsPatch = Schema.encodeSync(ServerSettingsPatch);
const decodeClaudeSettings = Schema.decodeUnknownSync(ClaudeSettings);

describe("storage cleanup settings", () => {
  it("enables safe retention defaults while keeping worktree deletion disabled", () => {
    expect(decodeServerSettings({}).worktreeCleanup).toBeNull();
    expect(decodeServerSettings({}).storageCleanup).toEqual({
      worktreeAfterDays: null,
      worktreeSettledAfterDays: null,
      worktreeOnMerge: false,
      worktreeOnDelete: false,
      worktreeUnchanged: false,
      worktreeKeepWhen: "uncommitted-changes",
      browserArtifactsAfterDays: 30,
      logsAfterDays: 7,
      codeModeArtifactsAfterDays: 7,
      coldPayloadsAfterDays: 7,
      providerSessionsAfterDays: 14,
    });
  });

  it("allows null (off) and 1..3650 but rejects 0 for storage retention day keys", () => {
    const retentionKeys = [
      "browserArtifactsAfterDays",
      "logsAfterDays",
      "codeModeArtifactsAfterDays",
      "coldPayloadsAfterDays",
      "providerSessionsAfterDays",
    ] as const;
    for (const key of retentionKeys) {
      expect(decodeServerSettingsPatch({ storageCleanup: { [key]: null } })).toEqual({
        storageCleanup: { [key]: null },
      });
      expect(decodeServerSettingsPatch({ storageCleanup: { [key]: 1 } })).toEqual({
        storageCleanup: { [key]: 1 },
      });
      expect(decodeServerSettingsPatch({ storageCleanup: { [key]: 3650 } })).toEqual({
        storageCleanup: { [key]: 3650 },
      });
      expect(() => decodeServerSettingsPatch({ storageCleanup: { [key]: 0 } })).toThrow();
      expect(() => decodeServerSettingsPatch({ storageCleanup: { [key]: 3651 } })).toThrow();
    }
  });

  it("decodes optional grace window, notice flag, and closed report entry kinds cleanly", () => {
    const withNotice = decodeServerSettings({
      storageCleanup: {
        defaultsGraceUntil: "2026-07-01T00:00:00.000Z",
        defaultsNoticeDismissed: true,
      },
    });
    expect(withNotice.storageCleanup.defaultsGraceUntil).toBe("2026-07-01T00:00:00.000Z");
    expect(withNotice.storageCleanup.defaultsNoticeDismissed).toBe(true);

    const decodeReport = Schema.decodeUnknownSync(StorageCleanupReport);
    const report = decodeReport({
      trigger: "automatic",
      startedAt: "2026-06-10T12:00:00.000Z",
      finishedAt: "2026-06-10T12:00:01.000Z",
      entries: [],
      counts: { removed: 0, kept: 0, failed: 0 },
      omittedCount: 0,
      bytesFreed: 128,
      codeModeArtifacts: { bytes: 64, threads: 1, files: 2, blobs: 1 },
      providerSessions: {
        bytes: 64,
        familiesRemoved: 1,
        familiesSkipped: 2,
        keptUserBytes: 512,
      },
      antigravityKeptUserBytes: 512,
      graceDelayed: true,
      graceUntil: "2026-06-17T12:00:00.000Z",
    });
    expect(report.codeModeArtifacts).toEqual({ bytes: 64, threads: 1, files: 2, blobs: 1 });
    expect(report.providerSessions).toEqual({
      bytes: 64,
      familiesRemoved: 1,
      familiesSkipped: 2,
      keptUserBytes: 512,
    });
    expect(report.antigravityKeptUserBytes).toBe(512);
    expect(report.graceDelayed).toBe(true);
    expect(() =>
      decodeReport({
        trigger: "automatic",
        startedAt: "2026-06-10T12:00:00.000Z",
        finishedAt: "2026-06-10T12:00:01.000Z",
        entries: [
          {
            kind: "provider-sessions",
            outcome: "removed",
            reason: "bad kind",
            path: null,
            threadId: null,
            threadTitle: null,
          },
        ],
        counts: { removed: 1, kept: 0, failed: 0 },
        omittedCount: 0,
      }),
    ).toThrow();
  });

  it("decodes older custom rules with the default local-file policy", () => {
    const settings = decodeServerSettings({
      worktreeCleanup: {
        mode: "custom",
        rules: {
          worktreeAfterDays: 8,
          worktreeOnMerge: false,
          worktreeOnDelete: false,
          worktreeUnchanged: false,
        },
      },
    });
    expect(settings.worktreeCleanup).toMatchObject({
      rules: { worktreeKeepWhen: "uncommitted-changes" },
    });
    expect(
      decodeServerSettingsPatch({ storageCleanup: { worktreeKeepWhen: "tracked-changes" } }),
    ).toEqual({ storageCleanup: { worktreeKeepWhen: "tracked-changes" } });
    expect(() =>
      decodeServerSettingsPatch({ storageCleanup: { worktreeKeepWhen: "unknown" } }),
    ).toThrow();
  });
});

it("drops an MCP server it cannot read and keeps the other servers and settings", () => {
  const projectId = ProjectId.make("project-a");
  const docs = { transport: { type: "stdio", command: "docs-mcp" } };
  const settings = decodeServerSettings({
    worktreesDirectory: "/work",
    mcpServers: {
      docs,
      // Tool names `mcp__onicode__x__…` and `mcp__onicode___…` would pass as Onicode's own.
      onicode__x: docs,
      onicode_: docs,
      onicode: docs,
      broken: { transport: { type: "ws" } },
    },
    projectSettingsOverrides: {
      [projectId]: { mcpServers: { docs: { enabled: false }, onicode__x: { enabled: true } } },
    },
  });
  expect(settings.worktreesDirectory).toBe("/work");
  expect(Object.keys(settings.mcpServers)).toEqual(["docs"]);
  expect(settings.projectSettingsOverrides[projectId]?.mcpServers).toEqual({
    docs: { enabled: false },
  });
});

describe("ServerSettings secret providers", () => {
  it("stores a provider environment secret reference in a layout older builds still decode", () => {
    const providerInstances = (secret: unknown) => ({
      codex: {
        driver: "codex",
        environment: [
          { name: "OPENAI_API_KEY", sensitive: true, value: "", secret },
          { name: "BASE_URL", value: "https://example.test" },
        ],
      },
    });
    const secret = { provider: "personal", reference: "op://Private/OpenAI/credential" };
    const environment = decodeServerSettings({ providerInstances: providerInstances(secret) })
      .providerInstances[ProviderInstanceId.make("codex")]?.environment;
    expect(environment).toEqual([
      { name: "OPENAI_API_KEY", value: secret, sensitive: true },
      { name: "BASE_URL", value: "https://example.test", sensitive: false },
    ]);

    const encoded = encodeProviderInstanceEnvironment(environment ?? []);
    expect(encoded).toEqual([
      { name: "OPENAI_API_KEY", value: "", sensitive: true, secret },
      { name: "BASE_URL", value: "https://example.test", sensitive: false },
    ]);
    expect(decodeProviderInstanceEnvironment(encoded)).toEqual(environment);
    expect(decodeStringOnlyEnvironment(encoded)).toEqual([
      { name: "OPENAI_API_KEY", value: "", sensitive: true },
      { name: "BASE_URL", value: "https://example.test", sensitive: false },
    ]);

    for (const invalid of [
      { provider: "My Vault", reference: "op://a/b/c" },
      { provider: "personal", reference: " " },
      { provider: "personal", reference: "op://Private/OpenAI\n/credential" },
      { provider: "personal", reference: "x".repeat(1025) },
    ]) {
      expect(() =>
        decodeServerSettings({ providerInstances: providerInstances(invalid) }),
      ).toThrow();
    }
  });
});

describe("custom model settings", () => {
  const capabilities = {
    optionDescriptors: [
      {
        id: "effort",
        label: "Reasoning",
        type: "select",
        options: [{ id: "high", label: "High", isDefault: true }],
      },
    ],
  };

  it("accepts legacy bare slugs alongside full entries", () => {
    const decoded = decodeClaudeSettings({
      customModels: ["bare-slug", { slug: "named", name: "Named", capabilities }],
    });
    expect(decoded.customModels).toEqual([
      "bare-slug",
      { slug: "named", name: "Named", capabilities },
    ]);
  });
});

describe("resolveIdleCompaction", () => {
  it("lets a Claude instance override the global default", () => {
    const settings = decodeServerSettings({
      idleCompaction: "off",
      providerInstances: {
        claude_work: { driver: "claudeAgent", config: { idleCompaction: "onReturn" } },
        claude_personal: { driver: "claudeAgent" },
      },
    });
    expect(resolveIdleCompaction(settings, ProviderInstanceId.make("claude_work"))).toBe(
      "onReturn",
    );
    expect(resolveIdleCompaction(settings, ProviderInstanceId.make("claude_personal"))).toBe("off");
    expect(resolveIdleCompaction(settings, ProviderInstanceId.make("claudeAgent"))).toBe("off");
  });

  it("keeps the legacy switch a boolean, as shipped clients decode it", () => {
    const encode = Schema.encodeSync(Schema.toCodecJson(ServerSettings));
    for (const mode of ["onReturn", "beforeCacheExpires", "off"] as const) {
      const encoded = encode(withIdleCompaction(DEFAULT_SERVER_SETTINGS, mode)) as {
        readonly compactIdleThreads: unknown;
        readonly idleCompaction: unknown;
      };
      expect(encoded.compactIdleThreads).toBe(mode === "beforeCacheExpires");
      expect(encoded.idleCompaction).toBe(mode);
    }
  });
});

describe("ClientSettings quit confirmation", () => {
  it.each([
    [true, "hold"],
    [false, "direct"],
  ] as const)("migrates the legacy %s value to %s", (legacyValue, mode) => {
    const settings = decodeClientSettings({ confirmQuit: legacyValue });

    expect(settings.confirmQuit).toBe(mode);
    expect(encodeClientSettings(settings).confirmQuit).toBe(mode);
  });
});

describe("provider enabled defaults", () => {
  it("resolves instance enabled state with explicit false winning", () => {
    const cursor = ProviderDriverKind.make("cursor");
    const codex = ProviderDriverKind.make("codex");
    expect(resolveProviderInstanceEnabled({ driver: cursor, config: {} })).toBe(false);
    expect(resolveProviderInstanceEnabled({ driver: codex, config: {} })).toBe(true);
    expect(
      resolveProviderInstanceEnabled({ driver: ProviderDriverKind.make("ollama"), config: {} }),
    ).toBe(true);
    expect(resolveProviderInstanceEnabled({ driver: cursor, enabled: true, config: {} })).toBe(
      true,
    );
    expect(resolveProviderInstanceEnabled({ driver: codex, enabled: false, config: {} })).toBe(
      false,
    );
    expect(resolveProviderInstanceEnabled({ driver: cursor, config: { enabled: true } })).toBe(
      true,
    );
    expect(
      resolveProviderInstanceEnabled({ driver: cursor, enabled: true, config: { enabled: false } }),
    ).toBe(false);
    expect(
      resolveProviderInstanceEnabled({ driver: codex, enabled: false, config: { enabled: true } }),
    ).toBe(false);
  });
});

describe("ServerSettings.sourceControlWritingStyle", () => {
  it.each([
    { legacy: "", mode: "repo_conventions", customInstructions: "" },
    { legacy: " \t\n ", mode: "repo_conventions", customInstructions: "" },
    {
      legacy: "  Prefer concise wording.\nKeep issue references.  ",
      mode: "custom",
      customInstructions: "Prefer concise wording.\nKeep issue references.",
    },
  ])("normalizes legacy writing style $legacy in snapshots only", ({ legacy, ...expected }) => {
    const style = { ...expected, followChangeRequestTemplates: true };
    for (const [input, normalized] of [
      [{ sourceControlWritingStyle: legacy }, { sourceControlWritingStyle: style }],
      [
        { projectSettingsOverrides: { project: { sourceControlWritingStyle: legacy } } },
        { projectSettingsOverrides: { project: { sourceControlWritingStyle: style } } },
      ],
    ] as const) {
      const settings = decodeServerSettings(input);
      expect(settings).toMatchObject(normalized);
      expect(encodeServerSettings(settings)).toMatchObject(normalized);
      expect(() => decodeServerSettingsPatch(input)).toThrow();
    }
  });
});

const decodeDeviceHostSettings = Schema.decodeSync(ServerSettings);

// `deviceHosts` as it was decoded before Expo hosts existed: an SSH host needs a target.

it("validates remote device hosts and rejects ambiguous host ids", () => {
  const host = { id: "mini", label: "Mac mini", target: "user@mini", port: 2222 };
  // Hosts saved before Expo hosts existed have no `kind`; they are SSH hosts.
  expect(decodeDeviceHostSettings({ deviceHosts: [host] }).deviceHosts).toEqual([
    { kind: "ssh", ...host },
  ]);
  expect(() => decodeDeviceHostSettings({ deviceHosts: [host, host] })).toThrow();
  expect(() => decodeDeviceHostSettings({ deviceHosts: [{ ...host, id: "local" }] })).toThrow();
  expect(() =>
    decodeDeviceHostSettings({ deviceHosts: [{ ...host, target: "-oProxyCommand=bad" }] }),
  ).toThrow();
  expect(() => decodeDeviceHostSettings({ deviceHosts: [{ ...host, port: 0 }] })).toThrow();
});

describe("ServerSettings project overrides across versions", () => {
  it("sends back an override key from a newer server when an older client edits the entry", () => {
    const projectId = ProjectId.make("project-a");
    // As an older client reads a newer server's settings, with one key it does not know.
    const entry = decodeServerSettings({
      projectSettingsOverrides: {
        [projectId]: { defaultAutoPull: true, addedByNewerServer: { mode: "kept" } },
      },
    }).projectSettingsOverrides[projectId];

    const sent = encodeServerSettingsPatch({
      projectSettingsOverrides: { [projectId]: { ...entry, defaultAutoPull: false } },
    });

    expect(decodeServerSettingsPatch(sent).projectSettingsOverrides?.[projectId]).toEqual({
      defaultAutoPull: false,
      addedByNewerServer: { mode: "kept" },
    });
  });
});

describe("resolveProjectProviderInstanceEnabled", () => {
  const projectId = "project-a" as ProjectId;
  const instanceId = ProviderInstanceId.make("codex_work");

  it("lets a project disable an instance the machine enabled", () => {
    const settings: ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: {
        [instanceId]: { driver: ProviderDriverKind.make("codex"), enabled: true },
      },
      projectSettingsOverrides: {
        [projectId]: { providerInstances: { [instanceId]: { enabled: false } } },
      },
    };
    expect(resolveProjectProviderInstanceEnabled(settings, projectId, instanceId)).toBe(false);
  });
});

describe("requiredScopesForProjectMutation", () => {
  it("adds the settings scope only when a mutation carries scripts", () => {
    const projectId = "project-1" as ProjectId;
    const commandId = "command-1" as CommandId;
    expect(
      requiredScopesForProjectMutation({ type: "project.update", commandId, projectId }),
    ).toEqual(["orchestration:operate"]);
    expect(
      requiredScopesForProjectMutation({
        type: "project.update",
        commandId,
        projectId,
        scripts: [],
      }),
    ).toEqual(["orchestration:operate", "settings:write"]);
  });
});

describe("server model preferences", () => {
  it("distinguishes unmigrated lists from deliberately cleared lists", () => {
    expect(decodeServerSettings({})).toMatchObject({
      favorites: null,
      providerModelPreferences: null,
    });
    const input = { favorites: [], providerModelPreferences: {} };
    expect(encodeServerSettings(decodeServerSettings(input))).toMatchObject(input);
    expect(decodeServerSettingsPatch(input)).toEqual(input);
  });
});

describe("requiredScopesForServerSettingsPatch", () => {
  it.each([
    { patch: {}, scopes: ["settings:write"] },
    { patch: { enablePreviewTunnel: false }, scopes: ["access:write"] },
    { patch: { tailnetSignIn: true }, scopes: ["settings:write", "access:write"] },
    { patch: { publicWebhooksEnabled: true }, scopes: ["access:write"] },
    { patch: { publicAgentsEnabled: false }, scopes: ["access:write"] },
    {
      patch: { enablePreviewTunnel: false, keepAwakeWhileAgentsWork: true },
      scopes: ["settings:write", "access:write"],
    },
  ] as const)("$patch needs $scopes", ({ patch, scopes }) => {
    expect(requiredScopesForServerSettingsPatch(patch)).toEqual(scopes);
  });
});

it.each(["chatgpt", "openai"])(
  "disables retired %s read aloud without resetting other preferences",
  (provider) => {
    const settings = decodeClientSettings({
      speechCorrectionWord: "correct",
      readAloud: {
        ...DEFAULT_READ_ALOUD_SETTINGS,
        provider,
        speed: 1.25,
        backgroundPlayback: false,
      },
    });
    expect(settings.readAloud).toEqual({
      ...DEFAULT_READ_ALOUD_SETTINGS,
      provider: "off",
      speed: 1.25,
      backgroundPlayback: false,
    });
    expect(settings.speechCorrectionWord).toBe("correct");
  },
);

describe("zero-overlap unified settings and legacy client keys", () => {
  it("keeps ServerSettings and ClientSettings schemas and patches strictly disjoint", () => {
    const serverKeys = new Set(Object.keys(ServerSettings.fields));
    const clientKeys = Object.keys(ClientSettingsSchema.fields);
    const serverPatchKeys = new Set(Object.keys(ServerSettingsPatch.fields));
    const clientPatchKeys = Object.keys(ClientSettingsPatch.fields);

    expect(clientKeys.filter((key) => serverKeys.has(key))).toEqual([]);
    expect(clientPatchKeys.filter((key) => serverPatchKeys.has(key))).toEqual([]);
    expect(Object.hasOwn(DEFAULT_CLIENT_SETTINGS, "favorites")).toBe(false);
    expect(Object.hasOwn(DEFAULT_CLIENT_SETTINGS, "githubStarPromptDismissed")).toBe(false);
    expect(Object.hasOwn(DEFAULT_CLIENT_SETTINGS, "providerModelPreferences")).toBe(false);
  });

  it("builds DEFAULT_UNIFIED_SETTINGS server-last with resolved non-null model preferences", () => {
    expect(DEFAULT_UNIFIED_SETTINGS.favorites).toEqual([]);
    expect(DEFAULT_UNIFIED_SETTINGS.providerModelPreferences).toEqual({});
    expect(DEFAULT_UNIFIED_SETTINGS.githubStarPromptDismissed).toBe(false);
    expect(DEFAULT_UNIFIED_SETTINGS.wordWrap).toBe(DEFAULT_CLIENT_SETTINGS.wordWrap);
    expect(DEFAULT_UNIFIED_SETTINGS.defaultRuntimeMode).toBe(
      DEFAULT_SERVER_SETTINGS.defaultRuntimeMode,
    );
  });

  it("decodes retired server-owned keys via LegacyClientSettings and preserves them in StoredClientSettingsSchema", () => {
    const provider = ProviderInstanceId.make("codex_work");
    const raw = {
      wordWrap: false,
      favorites: [{ provider, model: "gpt-5.6" }],
      githubStarPromptDismissed: true,
      providerModelPreferences: { [provider]: { hiddenModels: ["old"], modelOrder: ["gpt-5.6"] } },
    };

    const legacy = decodeLegacyClientSettings(raw);
    expect(legacy).toEqual({
      favorites: [{ provider, model: "gpt-5.6" }],
      githubStarPromptDismissed: true,
      providerModelPreferences: { [provider]: { hiddenModels: ["old"], modelOrder: ["gpt-5.6"] } },
    });

    const pureClient = decodeClientSettings(raw);
    expect(pureClient.wordWrap).toBe(false);
    expect(Object.hasOwn(pureClient, "favorites")).toBe(false);
    expect(Object.hasOwn(pureClient, "githubStarPromptDismissed")).toBe(false);
    expect(Object.hasOwn(pureClient, "providerModelPreferences")).toBe(false);

    const stored = decodeStoredClientSettings(raw);
    expect(encodeStoredClientSettings(stored)).toMatchObject(raw);
    const split = splitStoredClientSettings(stored);
    expect(split.settings).toEqual(pureClient);
    expect(split.legacy).toEqual(legacy);
    expect(split.unknown).toEqual({});
  });

  it("preserves unknown top-level keys across StoredClientSettings decode, update, and encode", () => {
    const provider = ProviderInstanceId.make("codex_work");
    const raw = {
      wordWrap: false,
      favorites: [{ provider, model: "gpt-5.6" }],
      futureClientFeature: { enabled: true, threshold: 3 },
      retiredExperimentalFlag: "kept",
    };

    const decoded = decodeStoredClientSettings(raw);
    const updated = { ...decoded, wordWrap: true };
    const encoded = encodeStoredClientSettings(updated) as Record<string, unknown>;

    expect(encoded.wordWrap).toBe(true);
    expect(encoded.favorites).toEqual([{ provider, model: "gpt-5.6" }]);
    expect(encoded.futureClientFeature).toEqual({ enabled: true, threshold: 3 });
    expect(encoded.retiredExperimentalFlag).toBe("kept");

    const split = splitStoredClientSettings(decoded);
    expect(Object.hasOwn(split.settings, "futureClientFeature")).toBe(false);
    expect(Object.hasOwn(split.settings, "retiredExperimentalFlag")).toBe(false);
    expect(split.legacy).toEqual({ favorites: [{ provider, model: "gpt-5.6" }] });
    expect(split.unknown).toEqual({
      futureClientFeature: { enabled: true, threshold: 3 },
      retiredExperimentalFlag: "kept",
    });
  });
});
