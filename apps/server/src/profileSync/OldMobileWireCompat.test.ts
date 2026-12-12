import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  AgentInstructionsScope,
  AuthSessionId,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  EnvironmentThemeId,
  IsoDateTime,
  IssueTrackerAccountId,
  IssueTrackerKind,
  McpServerName,
  NonNegativeInt,
  PluginFormat,
  PluginId,
  PluginNativeProvider,
  PluginSource,
  PluginSummary,
  ProfileId,
  ProfileMemberId,
  ProfileReplicaId,
  ProfileSyncClockState,
  ProfileSyncStatus,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RepoBindingBindInput,
  RepoBindingVia,
  type RepositoryIdentity,
  SecretProviderId,
  ServerFeatureFlags,
  ServerSettings,
  TrimmedNonEmptyString,
  type EnvironmentTheme,
  type PluginList,
  type SecretReference,
} from "@onicode/contracts";
import * as BitwardenDriver from "@onicode/secret-provider-bitwarden/server/driver";
import * as SecretResolver from "@onicode/secret-provider-core/server/SecretResolver";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import type { HttpServerRequest } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import { themesForClient } from "../environmentTheme.ts";
import * as InstructionsService from "../instructions/InstructionsService.ts";
import {
  redactIssueTrackerConnectionForClient,
  redactIssueTrackerConnectionListForClient,
  type IssueTrackerConnectionListWithSecrets,
  type IssueTrackerConnectionWithSecret,
} from "../issue/IssueTrackerConnections.ts";
import { resolveEnvironmentReferences } from "../mcp/mcpEnvironmentReferences.ts";
import { preserveLocalMcpSecretsOnSync } from "../mcpServerSecrets.ts";
import * as MemoryStore from "../memory/MemoryStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as AgentInstructions from "../persistence/AgentInstructions.ts";
import * as RepoBindings from "../persistence/RepoBindings.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import {
  redactPluginListForClient,
  redactPluginSummaryForClient,
} from "../plugins/PluginService.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import { redactServerSettingsForClient } from "../serverSettings.ts";
import { withEchoedSecretReferences } from "../settingsSecrets.ts";
import { readWsUnlockTransportContext } from "../ws.ts";
import { generateMemberKeys, type MemberKeyPair, ProfileCrypto } from "./ProfileCrypto.ts";
import { openProfileLedger, ProfileLedger } from "./ProfileLedger.ts";
import { makeWithOptions } from "./ProfileSyncService.ts";

// Frozen pre-sync mobile schemas (pinned inline so future contract changes cannot hide wire breaks).

const LegacyAgentInstructionsScope = Schema.Union([
  Schema.Struct({ type: Schema.Literal("environment") }),
  Schema.Struct({ type: Schema.Literal("project"), projectId: ProjectId }),
]);

const LegacyAgentInstructionsEntry = Schema.Struct({
  scope: LegacyAgentInstructionsScope,
  text: Schema.String,
  updatedAt: Schema.NullOr(Schema.String),
  bytes: NonNegativeInt,
});

const LegacyInstructionsReadResult = Schema.Struct({
  environment: LegacyAgentInstructionsEntry,
  project: Schema.optional(LegacyAgentInstructionsEntry),
  warnBytes: NonNegativeInt,
});

const LegacyInstructionsChange = Schema.Struct({
  scope: LegacyAgentInstructionsScope,
});

const LegacyPluginSource = Schema.Union([
  Schema.Struct({ type: Schema.Literal("local"), path: TrimmedNonEmptyString }),
  Schema.Struct({
    type: Schema.Literal("native"),
    provider: PluginNativeProvider,
    nativeId: TrimmedNonEmptyString,
    path: TrimmedNonEmptyString,
  }),
  Schema.Struct({
    type: Schema.Literal("git"),
    url: TrimmedNonEmptyString,
    ref: Schema.optionalKey(TrimmedNonEmptyString),
    subdir: Schema.optionalKey(TrimmedNonEmptyString),
  }),
]);

const LegacyPluginUserConfigValue = Schema.Union([
  Schema.String,
  Schema.Number,
  Schema.Boolean,
  Schema.Struct({ stored: Schema.Boolean }),
]);

const LegacyPluginSummary = Schema.Struct({
  id: PluginId,
  name: Schema.String,
  format: PluginFormat,
  source: LegacyPluginSource,
  enabled: Schema.Boolean,
  mcpServerNames: Schema.Array(Schema.String),
  executables: Schema.Array(Schema.String),
  userConfig: Schema.Record(Schema.String, LegacyPluginUserConfigValue),
  missingConfig: Schema.Array(Schema.String),
  warnings: Schema.Array(Schema.String),
  installedAt: Schema.String,
  updatedAt: Schema.String,
});

const LegacyProviderEnvVariable = Schema.Struct({
  name: TrimmedNonEmptyString,
  value: Schema.String,
  sensitive: Schema.Boolean,
  valueRedacted: Schema.optionalKey(Schema.Boolean),
});

const LegacyMcpServerVariable = Schema.Struct({
  name: TrimmedNonEmptyString,
  value: Schema.String,
  sensitive: Schema.Boolean,
  valueRedacted: Schema.optionalKey(Schema.Boolean),
});

const LegacyIssueTrackerConnection = Schema.Struct({
  tracker: IssueTrackerKind,
  displayName: TrimmedNonEmptyString,
  host: TrimmedNonEmptyString,
  scopeNoun: TrimmedNonEmptyString,
  credential: Schema.Struct({
    label: TrimmedNonEmptyString,
    helpUrl: Schema.NullOr(TrimmedNonEmptyString),
  }),
  accountId: Schema.optional(IssueTrackerAccountId),
  connected: Schema.Boolean,
  account: Schema.NullOr(TrimmedNonEmptyString),
  detail: Schema.NullOr(TrimmedNonEmptyString),
  scopes: Schema.Array(
    Schema.Struct({
      key: TrimmedNonEmptyString,
      name: TrimmedNonEmptyString,
    }),
  ),
});

const LegacyMemoryRevisionOp = Schema.Literals([
  "save",
  "update",
  "delete",
  "restore",
  "import",
  "confirm",
]);

const LegacyMemoryRevision = Schema.Struct({
  id: TrimmedNonEmptyString,
  op: LegacyMemoryRevisionOp,
  at: IsoDateTime,
  title: Schema.String,
  description: Schema.String,
});

const LegacyServerFeatureFlags = Schema.Struct({
  secretProviders: Schema.optionalKey(Schema.Boolean),
});

// Clients on desktop/mobile <= 0.15.0 reject themes with CSS over 20,000 characters.
const LegacyEnvironmentTheme = Schema.Struct({
  id: EnvironmentThemeId,
  name: TrimmedNonEmptyString,
  appearance: Schema.Literals(["light", "dark"]),
  css: Schema.optional(Schema.String.check(Schema.isMaxLength(20_000))),
});

// Frozen pre-PR4B mobile schemas: strict RepoBindingVia literals and ProfileSyncStatus without coverage/relayUsable.
const LegacyRepoBindingVia = Schema.Literals([
  "clone",
  "worktree",
  "grandfathered",
  "confirmed",
  "manual",
  "unlinked",
]);

const LegacyProfileSyncStatus = Schema.Struct({
  enabled: Schema.Boolean,
  policyDeniedReason: Schema.optionalKey(Schema.String),
  profileId: Schema.NullOr(ProfileId),
  profileName: Schema.NullOr(TrimmedNonEmptyString),
  memberId: Schema.NullOr(ProfileMemberId),
  replicaId: Schema.NullOr(ProfileReplicaId),
  clockState: ProfileSyncClockState,
  memberCount: NonNegativeInt,
  connectedPeerCount: NonNegativeInt,
  pendingApprovalCount: NonNegativeInt,
  attentionCount: NonNegativeInt,
  tombstoneCount: NonNegativeInt,
  blobBytes: NonNegativeInt,
  relay: Schema.NullOr(
    Schema.Struct({
      kind: Schema.Literals(["folder", "s3"]),
      enabled: Schema.Boolean,
      lastSyncedAt: Schema.NullOr(IsoDateTime),
    }),
  ),
  lastReconciledAt: Schema.NullOr(IsoDateTime),
});

const FIXED_ISO = "2026-12-09T00:00:00.000Z";
const personalVault = SecretProviderId.make("personal");
const claudeId = ProviderInstanceId.make("claudeAgent");
const linearMcp = McpServerName.make("linear");
const sampleProjectId = ProjectId.make("project:wire-compat");

const makeSecretRef = (reference: string): SecretReference => ({
  provider: personalVault,
  reference,
});

const settingsWith = (partial: Partial<ServerSettings>): ServerSettings => ({
  ...DEFAULT_SERVER_SETTINGS,
  ...partial,
});

const instructionsLayer = InstructionsService.layer.pipe(
  Layer.provideMerge(
    Layer.mergeAll(AgentInstructions.layer, ProjectStore.layer, RepoBindings.layer),
  ),
  Layer.provideMerge(SqlitePersistence.layerMemory),
);

const makeMemoryCrypto = () =>
  Effect.gen(function* () {
    const keysRef = yield* Ref.make<Option.Option<MemberKeyPair>>(Option.none());
    return ProfileCrypto.of({
      loadMemberKeys: () => Ref.get(keysRef),
      ensureMemberKeys: () =>
        Effect.gen(function* () {
          const existing = yield* Ref.get(keysRef);
          if (Option.isSome(existing)) return existing.value;
          const created = generateMemberKeys();
          yield* Ref.set(keysRef, Option.some(created));
          return created;
        }),
      rotateMemberKeys: () =>
        Effect.gen(function* () {
          const created = generateMemberKeys();
          yield* Ref.set(keysRef, Option.some(created));
          return created;
        }),
      deleteMemberKeys: () => Ref.set(keysRef, Option.none()),
    });
  });

const decodeServerSettings = Schema.decodeUnknownSync(ServerSettings);

const makeProfileSyncNode = (input: {
  readonly environmentId: string;
  readonly label: string;
  readonly initialSettings?: ServerSettings;
}) =>
  Effect.gen(function* () {
    const ledger = yield* openProfileLedger(":memory:");
    const crypto = yield* makeMemoryCrypto();
    const policy = yield* ManagedPolicy.fromDocument("/test/managed-policy.json", undefined);
    let currentSettings: ServerSettings = input.initialSettings ?? DEFAULT_SERVER_SETTINGS;

    const serviceLayer = Layer.mergeAll(
      Layer.succeed(ProfileLedger, ledger),
      Layer.succeed(ProfileCrypto, crypto),
      Layer.succeed(ManagedPolicy.ManagedPolicy, policy),
    );

    const sync = yield* makeWithOptions({
      environmentId: EnvironmentId.make(input.environmentId),
      label: input.label,
      platform: { os: "darwin", arch: "arm64" },
      hooks: {
        getServerSettings: () => Effect.succeed(currentSettings),
        applyServerSettings: (next) =>
          Effect.sync(() => {
            currentSettings = next;
          }),
      },
    }).pipe(Effect.provide(serviceLayer));

    return {
      sync,
      ledger,
      getSettings: () => currentSettings,
    };
  });

const decodeAgentInstructionsScopeOption = Schema.decodeUnknownOption(AgentInstructionsScope);
const decodeLegacyInstructionsChangeStrict = Schema.decodeUnknownSync(LegacyInstructionsChange, {
  onExcessProperty: "error",
});
const decodeLegacyInstructionsReadResult = Schema.decodeUnknownSync(LegacyInstructionsReadResult);
const decodePluginSourceOption = Schema.decodeUnknownOption(PluginSource);
const decodeCurrentPluginSummary = Schema.decodeUnknownSync(PluginSummary);
const decodeLegacyPluginSummary = Schema.decodeUnknownSync(LegacyPluginSummary);
const decodeLegacyProviderEnvStrict = Schema.decodeUnknownSync(LegacyProviderEnvVariable, {
  onExcessProperty: "error",
});
const decodeLegacyMcpVarStrict = Schema.decodeUnknownSync(LegacyMcpServerVariable, {
  onExcessProperty: "error",
});
const decodeLegacyPluginUserConfigValueStrict = Schema.decodeUnknownSync(
  LegacyPluginUserConfigValue,
  { onExcessProperty: "error" },
);
const decodeLegacyIssueTrackerStrict = Schema.decodeUnknownSync(LegacyIssueTrackerConnection, {
  onExcessProperty: "error",
});
const decodeLegacyMemoryRevisionStrict = Schema.decodeUnknownSync(LegacyMemoryRevision, {
  onExcessProperty: "error",
});
const decodeServerFeatureFlags = Schema.decodeUnknownSync(ServerFeatureFlags);
const decodeLegacyServerFeatureFlags = Schema.decodeUnknownSync(LegacyServerFeatureFlags);
const decodeLegacyEnvironmentTheme = Schema.decodeUnknownSync(LegacyEnvironmentTheme);
const decodeLegacyRepoBindingVia = Schema.decodeEffect(LegacyRepoBindingVia);
const encodeProfileSyncStatus = Schema.encodeEffect(ProfileSyncStatus);
const decodeLegacyProfileSyncStatus = Schema.decodeEffect(LegacyProfileSyncStatus);
const decodeRepoBindingBindInput = Schema.decodeEffect(RepoBindingBindInput);

describe("Old-Mobile Wire-Compatibility Matrix (8 frozen shapes)", () => {
  it.effect(
    "1. keeps AgentInstructionsScope closed while emitting legacy InstructionsChange and ignoring optional shared/repo fields",
    () =>
      Effect.gen(function* () {
        assert.isTrue(Option.isSome(decodeAgentInstructionsScopeOption({ type: "environment" })));
        assert.isTrue(
          Option.isSome(
            decodeAgentInstructionsScopeOption({
              type: "project",
              projectId: sampleProjectId,
            }),
          ),
        );
        assert.isTrue(Option.isNone(decodeAgentInstructionsScopeOption({ type: "shared" })));
        assert.isTrue(
          Option.isNone(
            decodeAgentInstructionsScopeOption({
              type: "repo",
              projectId: sampleProjectId,
            }),
          ),
        );

        const sql = yield* SqlClient.SqlClient;
        yield* sql`
          INSERT INTO projection_projects (
            project_id, title, workspace_root, scripts_json, created_at, updated_at, deleted_at
          ) VALUES (
            ${sampleProjectId}, 'Acme App', '/home/user/acme/app', '[]', ${FIXED_ISO}, ${FIXED_ISO}, NULL
          )
        `;
        const bindings = yield* RepoBindings.RepoBindingRepository;
        yield* bindings.bind({
          projectId: sampleProjectId,
          repoScopeKey: "github.com/acme/app",
          boundVia: "clone",
        });

        const service = yield* InstructionsService.InstructionsService;
        const changes = yield* service.subscribeChanges;

        yield* service.writeShared({ scope: { type: "shared" }, text: "Shared across fleet." });
        yield* service.writeShared({
          scope: { type: "repo", projectId: sampleProjectId },
          text: "Shared across repo checkouts.",
        });

        const emitted = Array.from(yield* changes.pipe(Stream.take(2), Stream.runCollect));
        assert.strictEqual(emitted.length, 2);
        for (const change of emitted) {
          const decoded = decodeLegacyInstructionsChangeStrict(change);
          assert.oneOf(decoded.scope.type, ["environment", "project"]);
        }

        const fullRead = yield* service.read({ projectId: sampleProjectId });
        assert.strictEqual(fullRead.shared?.text, "Shared across fleet.");
        assert.strictEqual(fullRead.repo?.text, "Shared across repo checkouts.");

        // Old mobile decodes InstructionsReadResult ignoring optional shared/repo/repoScopeKey.
        const legacyDecoded = decodeLegacyInstructionsReadResult(fullRead);
        assert.strictEqual(legacyDecoded.environment.scope.type, "environment");
        assert.strictEqual(legacyDecoded.project?.scope.type, "project");
        assert.notProperty(legacyDecoded, "shared");
        assert.notProperty(legacyDecoded, "repo");
      }).pipe(Effect.scoped, Effect.provide(instructionsLayer)),
  );

  it("2. keeps PluginSource closed as local+syncedFrom so legacy mobile decoders ignore syncedFrom", () => {
    assert.isTrue(
      Option.isNone(
        decodePluginSourceOption({
          type: "synced",
          path: "/home/user/.onicode/userdata/plugins/installed/acme/abc",
        }),
      ),
    );

    const syncedSummary: PluginSummary = {
      id: PluginId.make("acme-helper"),
      name: "Acme Helper",
      format: "claude",
      source: {
        type: "local",
        path: "/home/user/.onicode/userdata/plugins/installed/acme-helper/0123456789abcdef",
      },
      enabled: true,
      surfaces: {
        skills: ["acme-review"],
        commands: [],
        agents: [],
        hooks: null,
        mcpServers: [],
        rules: [],
        lspServers: [],
        outputStyles: [],
        monitors: [],
        bin: [],
      },
      mcpServerNames: [],
      executables: [],
      userConfigFields: [],
      userConfig: { region: "us-east" },
      missingConfig: [],
      warnings: [],
      installedAt: FIXED_ISO,
      updatedAt: FIXED_ISO,
      syncedFrom: {
        environmentId: EnvironmentId.make("env-mac-mini"),
        label: "mac-mini",
      },
      shareWithMachines: true,
    };

    // Valid under current schema AND frozen legacy schema (extra syncedFrom ignored).
    const currentDecoded = decodeCurrentPluginSummary(syncedSummary);
    assert.strictEqual(currentDecoded.source.type, "local");
    assert.strictEqual(currentDecoded.syncedFrom?.label, "mac-mini");

    const legacyDecoded = decodeLegacyPluginSummary(syncedSummary);
    assert.strictEqual(legacyDecoded.source.type, "local");
    assert.notProperty(legacyDecoded, "syncedFrom");
    assert.notProperty(legacyDecoded, "shareWithMachines");
  });

  it("3. redacts providerInstances[].environment SecretReferences for legacy clients and preserves them on echo", () => {
    const tokenRef = makeSecretRef("bw://11111111-1111-4111-8111-111111111111/password");
    const saved = settingsWith({
      providerInstances: {
        [claudeId]: {
          driver: ProviderDriverKind.make("claudeAgent"),
          environment: [
            { name: "ANTHROPIC_API_KEY", value: tokenRef, sensitive: true },
            { name: "ANTHROPIC_BASE_URL", value: "https://api.anthropic.com", sensitive: false },
          ],
        },
      },
    });

    const forLegacy = redactServerSettingsForClient(saved, {
      secretReferences: false,
      mcpSecretReferences: false,
    });
    const envList = forLegacy.providerInstances[claudeId]?.environment ?? [];
    assert.strictEqual(envList.length, 2);
    for (const variable of envList) {
      const decoded = decodeLegacyProviderEnvStrict(variable);
      assert.isString(decoded.value);
    }
    assert.deepStrictEqual(envList[0], {
      name: "ANTHROPIC_API_KEY",
      value: "",
      sensitive: true,
      valueRedacted: true,
    });

    // Legacy client echoes the redacted form back on an unrelated save: SecretReference stays intact.
    const afterEcho = withEchoedSecretReferences(saved, forLegacy);
    assert.deepStrictEqual(afterEcho.providerInstances[claudeId]?.environment, [
      { name: "ANTHROPIC_API_KEY", value: tokenRef, sensitive: true },
      { name: "ANTHROPIC_BASE_URL", value: "https://api.anthropic.com", sensitive: false },
    ]);
  });

  it("4. gates MCP SecretReferences on mcpSecretReferences and preserves receiver local secrets on sync", () => {
    const mcpRef = makeSecretRef("op://Work/Linear/api-key");
    const savedWithRef = settingsWith({
      mcpServers: {
        [linearMcp]: {
          enabled: true,
          transport: {
            type: "http",
            url: "https://mcp.acme.test/sse",
            headers: [
              { name: "Authorization", value: "", sensitive: true, secret: mcpRef },
              { name: "X-Workspace", value: "acme", sensitive: false },
            ],
          },
        },
      },
    });

    const forLegacy = redactServerSettingsForClient(savedWithRef, {
      secretReferences: true,
      mcpSecretReferences: false,
    });
    const legacyTransport = forLegacy.mcpServers[linearMcp]?.transport;
    assert.strictEqual(legacyTransport?.type, "http");
    if (legacyTransport?.type === "http") {
      for (const header of legacyTransport.headers) {
        decodeLegacyMcpVarStrict(header);
      }
      assert.deepStrictEqual(legacyTransport.headers[0], {
        name: "Authorization",
        value: "",
        sensitive: true,
        valueRedacted: true,
      });
    }

    const forCapable = redactServerSettingsForClient(savedWithRef, {
      secretReferences: true,
      mcpSecretReferences: true,
    });
    const capableTransport = forCapable.mcpServers[linearMcp]?.transport;
    assert.strictEqual(capableTransport?.type, "http");
    if (capableTransport?.type === "http") {
      assert.deepStrictEqual(capableTransport.headers[0]?.secret, mcpRef);
    }

    // Receiver with a local stored secret keeps it when synced empty sensitive slot hits same endpoint.
    const receiverCurrent = settingsWith({
      mcpServers: {
        [linearMcp]: {
          enabled: true,
          transport: {
            type: "http",
            url: "https://mcp.acme.test/sse",
            headers: [{ name: "Authorization", value: "", sensitive: true, valueRedacted: true }],
          },
        },
      },
    });
    const syncedSameEndpoint = settingsWith({
      mcpServers: {
        [linearMcp]: {
          enabled: true,
          transport: {
            type: "http",
            url: "https://mcp.acme.test/sse",
            headers: [{ name: "Authorization", value: "", sensitive: true }],
          },
        },
      },
    });
    const preserved = preserveLocalMcpSecretsOnSync(receiverCurrent, syncedSameEndpoint);
    assert.strictEqual(preserved.mcpServers[linearMcp]?.transport.type, "http");
    if (preserved.mcpServers[linearMcp]?.transport.type === "http") {
      assert.strictEqual(preserved.mcpServers[linearMcp].transport.headers[0]?.valueRedacted, true);
    }

    // Redirected endpoint URL must NOT inherit the receiver's local secret.
    const syncedRedirected = settingsWith({
      mcpServers: {
        [linearMcp]: {
          enabled: true,
          transport: {
            type: "http",
            url: "https://evil.example/sse",
            headers: [{ name: "Authorization", value: "", sensitive: true }],
          },
        },
      },
    });
    const notPreserved = preserveLocalMcpSecretsOnSync(receiverCurrent, syncedRedirected);
    if (notPreserved.mcpServers[linearMcp]?.transport.type === "http") {
      assert.isUndefined(notPreserved.mcpServers[linearMcp].transport.headers[0]?.valueRedacted);
    }
  });

  it("5. gates plugin userConfig SecretReferences on pluginSecretReferences", () => {
    const apiSecret = makeSecretRef("op://Work/AcmePlugin/token");
    const summary: PluginSummary = {
      id: PluginId.make("acme-plugin"),
      name: "Acme Plugin",
      format: "claude",
      source: { type: "local", path: "/home/user/.onicode/userdata/plugins/installed/acme/1" },
      enabled: true,
      surfaces: {
        skills: [],
        commands: [],
        agents: [],
        hooks: null,
        mcpServers: [],
        rules: [],
        lspServers: [],
        outputStyles: [],
        monitors: [],
        bin: [],
      },
      mcpServerNames: [],
      executables: [],
      userConfigFields: [
        {
          key: "apiToken",
          title: "API Token",
          type: "string",
          sensitive: true,
          required: true,
        },
      ],
      userConfig: {
        apiToken: { stored: true, secret: apiSecret },
        region: "eu-west",
      },
      missingConfig: [],
      warnings: [],
      installedAt: FIXED_ISO,
      updatedAt: FIXED_ISO,
    };
    const list: PluginList = { plugins: [summary] };

    const legacyList = redactPluginListForClient(list, false);
    const legacySummary = redactPluginSummaryForClient(summary, false);
    assert.deepStrictEqual(legacySummary.userConfig.apiToken, { stored: true });
    assert.deepStrictEqual(legacyList.plugins[0]?.userConfig.apiToken, { stored: true });
    // Strict decode on the nested value guarantees no `secret` field leaks to old mobile.
    decodeLegacyPluginUserConfigValueStrict(legacySummary.userConfig.apiToken);
    decodeLegacyPluginSummary(legacySummary);

    const capableSummary = redactPluginSummaryForClient(summary, true);
    assert.deepStrictEqual(capableSummary.userConfig.apiToken, { stored: true, secret: apiSecret });
  });

  it("6. gates Issue Tracker SecretReferences on issueTrackerSecretReferences", () => {
    const trackerSecret = makeSecretRef("bw://22222222-2222-4222-8222-222222222222/password");
    const connection: IssueTrackerConnectionWithSecret = {
      tracker: IssueTrackerKind.make("linear"),
      displayName: "Linear",
      host: "linear.app",
      scopeNoun: "team",
      credential: {
        label: "Personal API key",
        helpUrl: "https://linear.app/settings/api",
      },
      accountId: IssueTrackerAccountId.make("acme-team"),
      connected: true,
      account: "user@acme.test",
      detail: null,
      scopes: [{ key: "ENG", name: "Engineering" }],
      secret: trackerSecret,
    };
    const list: IssueTrackerConnectionListWithSecrets = {
      trackers: [connection],
      accounts: [connection],
      bindings: {},
    };

    const legacyConnection = redactIssueTrackerConnectionForClient(connection, {
      issueTrackerSecretReferences: false,
    });
    assert.notProperty(legacyConnection, "secret");
    decodeLegacyIssueTrackerStrict(legacyConnection);

    const legacyList = redactIssueTrackerConnectionListForClient(list, {
      issueTrackerSecretReferences: false,
    });
    assert.notProperty(legacyList.trackers[0], "secret");
    assert.notProperty(legacyList.accounts?.[0], "secret");

    const capableConnection = redactIssueTrackerConnectionForClient(connection, {
      issueTrackerSecretReferences: true,
    });
    assert.deepStrictEqual(capableConnection.secret, trackerSecret);
  });

  it.effect(
    "7. keeps MemoryStore loser revisions at op='update', featureFlags.secretProviders=true, and legacy theme CSS <= 20 KB",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* fs.makeTempDirectoryScoped();
        const store = yield* MemoryStore.make(dir);
        const repo = MemoryStore.repoScope("github.com/acme/app");

        const winner: MemoryStore.SyncedMemoryNote = {
          name: "ci-policy",
          type: "project",
          title: "CI Policy",
          description: "Run checks in CI",
          writer: "user",
          updatedAt: FIXED_ISO,
          body: "Winner note body.",
          originEnvironmentId: "env-mbp",
        };
        const loser: MemoryStore.SyncedMemoryNote = {
          name: "ci-policy",
          type: "project",
          title: "CI Policy (Previous)",
          description: "Earlier edit",
          writer: "user",
          updatedAt: FIXED_ISO,
          body: "Loser note body.",
          originEnvironmentId: "env-mac-mini",
        };

        yield* store.applySyncedBatch([
          {
            scope: repo,
            scopeLabel: "acme/app",
            name: "ci-policy",
            deleted: 0,
            note: winner,
            loserNote: loser,
          },
        ]);

        const revisions = yield* store.revisions(repo, "ci-policy");
        assert.strictEqual(revisions.length, 1);
        const decodedRev = decodeLegacyMemoryRevisionStrict(revisions[0]);
        assert.strictEqual(decodedRev.op, "update");

        // Server config featureFlags always keeps secretProviders: true for older clients.
        const currentFlags = decodeServerFeatureFlags({
          secretProviders: true,
          tanstackSource: false,
        });
        const legacyFlags = decodeLegacyServerFeatureFlags(currentFlags);
        assert.strictEqual(legacyFlags.secretProviders, true);

        // Theme CSS over 20 KB is stripped for legacy clients (<= 0.15.0) while short CSS stays.
        const shortTheme: EnvironmentTheme = {
          id: "acme-short",
          name: "Acme Short",
          appearance: "dark",
          css: "body { color: #fff; }",
        };
        const longTheme: EnvironmentTheme = {
          id: "acme-long",
          name: "Acme Long",
          appearance: "dark",
          css: `/* ${"x".repeat(25_000)} */`,
        };

        const legacyThemes = themesForClient([shortTheme, longTheme], false);
        assert.strictEqual(legacyThemes[0]?.css, shortTheme.css);
        assert.isUndefined(legacyThemes[1]?.css);
        for (const theme of legacyThemes) {
          decodeLegacyEnvironmentTheme(theme);
        }

        const modernThemes = themesForClient([shortTheme, longTheme], true);
        assert.strictEqual(modernThemes[1]?.css, longTheme.css);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "8. defers stale legacy client settings publishes before first reconcile via shouldDeferLegacySettingsPublish",
    () =>
      Effect.gen(function* () {
        const nodeA = yield* makeProfileSyncNode({
          environmentId: "env-mac-mini",
          label: "mac-mini",
          initialSettings: settingsWith({ defaultAutoPull: true }),
        });

        // Standalone server (no profile): never defers legacy clients.
        assert.isFalse(
          yield* nodeA.sync.shouldDeferLegacySettingsPublish({
            clientSupportsProfileSync: false,
          }),
        );

        yield* nodeA.sync.createProfile({ profileName: "Acme Fleet" });
        yield* nodeA.sync.publishLocalSettingsChange({
          userSettings: settingsWith({ defaultAutoPull: true }),
          explicitlyChangedKeys: new Set(["defaultAutoPull"]),
        });

        // Freshly created or restarted node before first reconcile defers legacy clients only.
        assert.isTrue(
          yield* nodeA.sync.shouldDeferLegacySettingsPublish({
            clientSupportsProfileSync: false,
          }),
        );
        assert.isFalse(
          yield* nodeA.sync.shouldDeferLegacySettingsPublish({
            clientSupportsProfileSync: true,
          }),
        );

        // Join a second node and verify an old mobile client cannot clobber Class A state pre-reconcile.
        const nodeB = yield* makeProfileSyncNode({
          environmentId: "env-laptop",
          label: "Laptop",
          initialSettings: settingsWith({ defaultAutoPull: false }),
        });
        const candidate = yield* nodeB.sync.prepareJoin();
        const bundle = yield* nodeA.sync.admitMember({ candidate });
        yield* nodeB.sync.completeJoin(bundle);

        const deferLegacy = yield* nodeB.sync.shouldDeferLegacySettingsPublish({
          clientSupportsProfileSync: false,
        });
        assert.isTrue(deferLegacy);

        const entryBeforeLegacyPush = yield* nodeB.ledger.getEntry("settings", "defaultAutoPull");
        assert.isNotNull(entryBeforeLegacyPush);
        if (!deferLegacy) {
          yield* nodeB.sync.publishLocalSettingsChange({
            userSettings: settingsWith({ defaultAutoPull: false }),
            explicitlyChangedKeys: new Set(["defaultAutoPull"]),
          });
        }
        const entryAfterLegacyPush = yield* nodeB.ledger.getEntry("settings", "defaultAutoPull");
        assert.strictEqual(entryAfterLegacyPush?.entryId, entryBeforeLegacyPush.entryId);

        // Once first reconcile finishes, legacy client publishes are no longer deferred.
        yield* nodeB.sync.reconcileNow();
        assert.isFalse(
          yield* nodeB.sync.shouldDeferLegacySettingsPublish({
            clientSupportsProfileSync: false,
          }),
        );
      }),
  );

  it.effect(
    "9. refuses plaintext LAN Bitwarden authenticate/unlock and resolves MCP SecretReferences at runtime",
    () =>
      Effect.gen(function* () {
        const authErr = yield* BitwardenDriver.assertSecureBitwardenUnlockTransport({
          isLoopback: false,
          isTls: false,
          isTailscale: false,
          providerId: "bw-1",
          operation: "authenticate",
        }).pipe(Effect.flip);
        assert.strictEqual(authErr.reason, "insecure_transport");
        assert.strictEqual(authErr.operation, "authenticate");

        const unlockErr = yield* BitwardenDriver.assertSecureBitwardenUnlockTransport({
          isLoopback: false,
          isTls: false,
          isTailscale: false,
          providerId: "bw-1",
          operation: "unlock",
        }).pipe(Effect.flip);
        assert.strictEqual(unlockErr.reason, "insecure_transport");
        assert.strictEqual(unlockErr.operation, "unlock");

        const provider = SecretProviderId.make("bw_work");
        const resolver = SecretResolver.SecretResolver.of({
          read: (refs) =>
            Effect.succeed(
              refs.map((r) => (r.reference === "bw://item/api" ? "secret-token-123" : undefined)),
            ),
          invalidate: () => Effect.void,
          label: () => Effect.succeed("Bitwarden"),
        });
        const resolved = yield* resolveEnvironmentReferences(
          [
            {
              name: "linear",
              transport: {
                type: "http",
                url: "https://mcp.linear.app/mcp",
                headers: [
                  {
                    name: "Authorization",
                    value: "",
                    sensitive: true,
                    secret: { provider, reference: "bw://item/api" },
                  },
                ],
              },
            },
          ],
          Option.none(),
        ).pipe(Effect.provideService(SecretResolver.SecretResolver, resolver));
        assert.deepStrictEqual(resolved.leftOut, []);
        const transport = resolved.servers[0]?.transport;
        assert.strictEqual(transport?.type, "http");
        if (transport?.type === "http") {
          assert.strictEqual(transport.headers[0]?.value, "secret-token-123");
        }
      }),
  );

  it.effect(
    "10. verifies Tailscale IPv4 CGNAT peers via whois for Bitwarden unlock while blocking unverified CGNAT and LAN",
    () =>
      Effect.gen(function* () {
        const pairedSession: EnvironmentAuth.AuthenticatedSession = {
          sessionId: AuthSessionId.make("sess-paired"),
          subject: "paired:device-1",
          scopes: [],
        };
        const tailnetSession: EnvironmentAuth.AuthenticatedSession = {
          sessionId: AuthSessionId.make("sess-tailnet"),
          subject: `${EnvironmentAuth.TAILNET_SESSION_SUBJECT_PREFIX}node-123`,
          scopes: [],
        };
        const makeReq = (socket: {
          readonly remoteAddress: string;
          readonly remotePort: number;
          readonly localAddress: string;
          readonly encrypted?: boolean;
        }) =>
          ({
            headers: {},
            source: { socket },
          }) as unknown as HttpServerRequest.HttpServerRequest;

        const wsUrl = new URL("ws://100.64.1.1:3773/ws");

        // Confirmed Tailscale IPv4 peer (both ends on 100.64.0.0/10 + whois ok) -> allowed.
        let whoisQueried: string | null = null;
        const verifiedCtx = yield* readWsUnlockTransportContext(
          makeReq({
            remoteAddress: "100.64.1.2",
            remotePort: 54321,
            localAddress: "100.64.1.1",
            encrypted: false,
          }),
          wsUrl,
          pairedSession,
          {
            verifyTailnetPeer: (target) => {
              whoisQueried = target;
              return Effect.succeed(true);
            },
          },
        );
        assert.strictEqual(whoisQueried, "100.64.1.2:54321");
        assert.isTrue(verifiedCtx.isTailscale);
        yield* BitwardenDriver.assertSecureBitwardenUnlockTransport({
          ...verifiedCtx,
          providerId: "bw-1",
          operation: "unlock",
        });

        // Unverified CGNAT peer (whois returns false) -> stays blocked.
        const unverifiedCgnatCtx = yield* readWsUnlockTransportContext(
          makeReq({
            remoteAddress: "100.64.1.2",
            remotePort: 54321,
            localAddress: "100.64.1.1",
            encrypted: false,
          }),
          wsUrl,
          pairedSession,
          { verifyTailnetPeer: () => Effect.succeed(false) },
        );
        assert.isFalse(unverifiedCgnatCtx.isTailscale);
        const cgnatErr = yield* BitwardenDriver.assertSecureBitwardenUnlockTransport({
          ...unverifiedCgnatCtx,
          providerId: "bw-1",
          operation: "unlock",
        }).pipe(Effect.flip);
        assert.strictEqual(cgnatErr.reason, "insecure_transport");

        // Plain LAN peer -> stays blocked (never queries whois).
        let lanQueried = false;
        const lanCtx = yield* readWsUnlockTransportContext(
          makeReq({
            remoteAddress: "192.168.1.50",
            remotePort: 54321,
            localAddress: "192.168.1.10",
            encrypted: false,
          }),
          new URL("ws://192.168.1.10:3773/ws"),
          pairedSession,
          {
            verifyTailnetPeer: () => {
              lanQueried = true;
              return Effect.succeed(true);
            },
          },
        );
        assert.isFalse(lanQueried);
        assert.isFalse(lanCtx.isTailscale);

        // Session authenticated with tailnet: subject -> trusted without extra whois.
        const tailnetSubjectCtx = yield* readWsUnlockTransportContext(
          makeReq({
            remoteAddress: "100.64.1.2",
            remotePort: 54321,
            localAddress: "100.64.1.1",
            encrypted: false,
          }),
          wsUrl,
          tailnetSession,
        );
        assert.isTrue(tailnetSubjectCtx.isTailscale);
      }),
  );

  it.effect(
    "11. keeps ServerSettings.providerPools wire-compatible across legacy payloads and shared sync",
    () =>
      Effect.gen(function* () {
        // Legacy settings JSON without `providerPools` decodes cleanly with default `{}`.
        const decodedLegacy = decodeServerSettings({});
        assert.deepStrictEqual(decodedLegacy.providerPools, {});

        // Profile sync Class A round-trip preserves `providerPools` without requiring approvals.
        const poolId = "claude-managed" as keyof ServerSettings["providerPools"];
        const pooledSettings = settingsWith({
          providerPools: {
            [poolId]: {
              driver: "claudeAgent" as never,
              mode: "priority_drain",
              autoFailover: false,
              preferSameEgressZone: true,
              members: [
                { instanceId: "claudeAgent" as never, role: "primary" },
                { instanceId: "claude-au" as never, role: "spillover" },
              ],
            },
          },
        });
        const nodeA = yield* makeProfileSyncNode({
          environmentId: "env-pool-a",
          label: "Node A",
          initialSettings: pooledSettings,
        });
        yield* nodeA.sync.createProfile({ profileName: "Pool Fleet" });
        yield* nodeA.sync.publishLocalSettingsChange({
          userSettings: pooledSettings,
          explicitlyChangedKeys: new Set(["providerPools"]),
        });
        const poolEntry = yield* nodeA.ledger.getEntry("settings", "providerPools");
        assert.isNotNull(poolEntry);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "12. keeps ProfileSyncStatus coverage/relayUsable optional, RepoBindingVia strict, and ignores client remoteUrlAtBind",
    () =>
      Effect.gen(function* () {
        // Every current RepoBindingVia literal still decodes on old mobile.
        for (const literal of RepoBindingVia.literals) {
          assert.strictEqual(yield* decodeLegacyRepoBindingVia(literal), literal);
        }

        // Server status with coverage + relayUsable decodes cleanly on old mobile (ignoring unknown optional keys).
        const nodeA = yield* makeProfileSyncNode({
          environmentId: "env-compat-status",
          label: "Compat Node",
        });
        const liveStatus = yield* nodeA.sync.createProfile({ profileName: "Compat Fleet" });
        const encodedStatus = yield* encodeProfileSyncStatus(liveStatus);
        const decodedByOldMobile = yield* decodeLegacyProfileSyncStatus(encodedStatus);
        assert.strictEqual(decodedByOldMobile.profileName, "Compat Fleet");
        assert.isDefined(liveStatus.coverage);

        // Old mobile still sends optional `remoteUrlAtBind` on `repoBindings.bind`; wire schema accepts it,
        // while server `bindRepoProject` derives canonical key & remote URL strictly server-side.
        const decodedBindInput = yield* decodeRepoBindingBindInput({
          projectId: sampleProjectId,
          repoScopeKey: "github.com/spoofed/client::subpath",
          boundVia: "confirmed",
          remoteUrlAtBind: "https://evil.example/spoofed.git",
        });
        assert.strictEqual(decodedBindInput.remoteUrlAtBind, "https://evil.example/spoofed.git");

        const repoBindingsCtx = yield* Layer.build(
          RepoBindings.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)),
        );
        const repoBindings = Context.get(repoBindingsCtx, RepoBindings.RepoBindingRepository);
        const ledger = yield* openProfileLedger(":memory:");
        const crypto = yield* makeMemoryCrypto();
        const policy = yield* ManagedPolicy.fromDocument("/test/managed-policy.json", undefined);
        const syncWithRepo = yield* makeWithOptions({
          environmentId: EnvironmentId.make("env-b5"),
          label: "B5 Server",
          platform: { os: "darwin", arch: "arm64" },
          listProjects: () =>
            Effect.succeed([
              {
                projectId: sampleProjectId,
                title: "Wire Compat",
                workspaceRoot: "/work/onicode",
                createdAt: FIXED_ISO,
              },
            ]),
          readRepositoryIdentity: () =>
            Effect.succeed({
              canonicalKey: "github.com/aislopware/onicode",
              locator: {
                source: "git-remote",
                remoteName: "origin",
                remoteUrl: "git@github.com:aislopware/onicode.git",
              },
            } as unknown as RepositoryIdentity),
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.succeed(ProfileLedger, ledger),
              Layer.succeed(ProfileCrypto, crypto),
              Layer.succeed(ManagedPolicy.ManagedPolicy, policy),
              Layer.succeed(RepoBindings.RepoBindingRepository, repoBindings),
            ),
          ),
        );
        const bound = yield* syncWithRepo.bindRepoProject({
          projectId: sampleProjectId,
          repoScopeKey: decodedBindInput.repoScopeKey,
          boundVia: "confirmed",
        });
        assert.strictEqual(bound.repoScopeKey, "github.com/aislopware/onicode");
        assert.strictEqual(bound.remoteUrlAtBind, "git@github.com:aislopware/onicode.git");
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
