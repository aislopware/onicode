import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  AgentInstructionsScope,
  AuthSessionId,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  EnvironmentThemeId,
  IsoDateTime,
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
  RepoBindingBindInput,
  RepoBindingVia,
  type RepositoryIdentity,
  ServerSettings,
  TrimmedNonEmptyString,
  type EnvironmentTheme,
} from "@onicode/contracts";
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
import { preserveLocalMcpSecretsOnSync } from "../mcpServerSecrets.ts";
import * as MemoryStore from "../memory/MemoryStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as AgentInstructions from "../persistence/AgentInstructions.ts";
import * as RepoBindings from "../persistence/RepoBindings.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import { isSecureBrokerSyncTransport } from "../secrets/brokerTransport.ts";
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
const linearMcp = McpServerName.make("linear");
const sampleProjectId = ProjectId.make("project:wire-compat");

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
const decodeLegacyMemoryRevisionStrict = Schema.decodeUnknownSync(LegacyMemoryRevision, {
  onExcessProperty: "error",
});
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

  it("3. preserves receiver local MCP secrets on sync only when destination URL matches", () => {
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

  it.effect(
    "4. keeps MemoryStore loser revisions at op='update' and legacy theme CSS <= 20 KB",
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

  it("9. refuses plaintext LAN broker approver sync transport", () => {
    assert.isFalse(
      isSecureBrokerSyncTransport({
        isLoopback: false,
        isTls: false,
        isTailscale: false,
      }),
    );
    assert.isTrue(
      isSecureBrokerSyncTransport({
        isLoopback: true,
        isTls: false,
        isTailscale: false,
      }),
    );
    assert.isTrue(
      isSecureBrokerSyncTransport({
        isLoopback: false,
        isTls: true,
        isTailscale: false,
      }),
    );
    assert.isTrue(
      isSecureBrokerSyncTransport({
        isLoopback: false,
        isTls: false,
        isTailscale: true,
      }),
    );
  });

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
        assert.isTrue(isSecureBrokerSyncTransport(verifiedCtx));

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
        assert.isFalse(isSecureBrokerSyncTransport(unverifiedCgnatCtx));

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
