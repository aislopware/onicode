import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  AuthAccessWriteScope,
  AuthSettingsWriteScope,
  AuthStandardClientScopes,
  CommandId,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  EventId,
  type ManagedPolicyDocument,
  type McpServerName,
  MemoryScopeId,
  PROFILE_SYNC_CAPABILITY_PERSISTENT_V1,
  PeerLinkError,
  ProfileId,
  ProfileMemberId,
  ProfileReplicaId,
  ProfileSyncError,
  PluginId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderPoolId,
  ScheduledTaskId,
  type RepositoryIdentity,
  type ServerSettings,
} from "@onicode/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";

import * as ServerConfig from "../config.ts";
import * as EnvironmentTheme from "../environmentTheme.ts";
import * as Keybindings from "../keybindings.ts";
import { SyncToolkit } from "../mcp/toolkits/sync/tools.ts";
import * as MemoryStore from "../memory/MemoryStore.ts";
import * as FeatureMetrics from "../observability/FeatureMetrics.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as AgentInstructions from "../persistence/AgentInstructions.ts";
import { PersistenceSqlError } from "../persistence/Errors.ts";
import * as RepoBindings from "../persistence/RepoBindings.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as ServerSettingsModule from "../serverSettings.ts";
import * as SkillFetcher from "../skills/SkillFetcher.ts";
import * as SkillStore from "../skills/SkillStore.ts";
import { backfillCursorKey, upgradeGrandfatherCursorKey } from "./ProfileBackfill.ts";
import {
  generateMemberKeys,
  type MemberKeyPair,
  ProfileCrypto,
  sha256Hex,
} from "./ProfileCrypto.ts";
import { openProfileLedger, ProfileLedger, ProfileLedgerError } from "./ProfileLedger.ts";
import { resolveRoster } from "./ProfileMembership.ts";
import {
  decodeEntryJsonPayload,
  encodeEntryJsonPayload,
  type SyncedRepoSettingsPayload,
  type SyncedSkillPayload,
} from "./ProfileProjector.ts";
import {
  applyProjectMutationBindingHook,
  layer as profileSyncLayer,
  makeReconcileGateLayer,
  makeWithOptions,
  ProfileSyncService,
  type ProfileSyncServiceOptions,
} from "./ProfileSyncService.ts";
import {
  ProfileTransportError,
  createMemoryByteStreamPair,
  startPersistentSyncSession,
  syncSession,
} from "./ProfileTransport.ts";
import type { CollectRepoBindingEvidenceInput } from "./RepoBindingPolicy.ts";

const UTF8_ENCODER = new TextEncoder();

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

const makeNode = (input: {
  readonly environmentId: string;
  readonly label: string;
  readonly initialSettings?: ServerSettings;
  readonly rawStoredSettings?: Readonly<Record<string, unknown>>;
  readonly managedPolicyDoc?: ManagedPolicyDocument;
  readonly descriptorAlwaysOn?: boolean | (() => boolean | undefined);
  readonly wrapLedger?: (ledger: ProfileLedger["Service"]) => ProfileLedger["Service"];
  readonly options?: Omit<
    ProfileSyncServiceOptions,
    "environmentId" | "label" | "platform" | "readRawUserSettings"
  >;
}) =>
  Effect.gen(function* () {
    const rawLedger = yield* openProfileLedger(":memory:");
    const ledger = input.wrapLedger !== undefined ? input.wrapLedger(rawLedger) : rawLedger;
    const crypto = yield* makeMemoryCrypto();
    const policy = yield* ManagedPolicy.fromDocument(
      "/test/managed-policy.json",
      input.managedPolicyDoc,
    );

    let settings: ServerSettings = input.initialSettings ?? DEFAULT_SERVER_SETTINGS;
    let rawStored: Readonly<Record<string, unknown>> | undefined = input.rawStoredSettings;
    const appliedSkills: Array<{ readonly slug: string; readonly contentHash: string }> = [];
    let applySettingsCalls = 0;

    const baseServiceLayer = Layer.mergeAll(
      Layer.succeed(ProfileLedger, ledger),
      Layer.succeed(ProfileCrypto, crypto),
      Layer.succeed(ManagedPolicy.ManagedPolicy, policy),
    );
    const serviceLayer =
      input.descriptorAlwaysOn !== undefined
        ? Layer.mergeAll(
            baseServiceLayer,
            Layer.succeed(
              ServerEnvironment.ServerEnvironment,
              ServerEnvironment.ServerEnvironment.of({
                getEnvironmentId: Effect.succeed(EnvironmentId.make(input.environmentId)),
                getDescriptor: Effect.sync(() => {
                  const alwaysOn =
                    typeof input.descriptorAlwaysOn === "function"
                      ? input.descriptorAlwaysOn()
                      : input.descriptorAlwaysOn;
                  return {
                    environmentId: EnvironmentId.make(input.environmentId),
                    label: input.label,
                    platform: { os: "darwin", arch: "arm64" },
                    serverVersion: "0.41.1",
                    ...(alwaysOn !== undefined ? { alwaysOn } : {}),
                    capabilities: {},
                  };
                }),
              }),
            ),
          )
        : baseServiceLayer;

    const sync = yield* makeWithOptions({
      environmentId: EnvironmentId.make(input.environmentId),
      label: input.label,
      platform: { os: "darwin", arch: "arm64" },
      readRawUserSettings: () => Effect.succeed(rawStored),
      ...input.options,
      hooks: {
        getServerSettings: () => Effect.succeed(settings),
        applyServerSettings: (next) =>
          Effect.sync(() => {
            applySettingsCalls += 1;
            settings = next;
          }),
        applySkill: ({ slug, payload }) =>
          Effect.sync(() => {
            appliedSkills.push({ slug, contentHash: payload.contentHash });
          }),
        ...input.options?.hooks,
      },
    }).pipe(Effect.provide(serviceLayer));

    return {
      sync,
      ledger,
      crypto,
      getSettings: () => settings,
      getApplySettingsCalls: () => applySettingsCalls,
      setSettings: (next: ServerSettings, nextRaw?: Readonly<Record<string, unknown>>) => {
        settings = next;
        rawStored = nextRaw;
      },
      appliedSkills,
    };
  });

/** Copies all ledger entries and blobs from `src` into `dst` with Ed25519 signature verification. */
const syncLedgerEntries = Effect.fn("Test.syncLedgerEntries")(function* (
  src: ProfileLedger["Service"],
  dst: ProfileLedger["Service"],
) {
  const srcProfile = yield* src.getProfile();
  if (srcProfile === null) return;
  const allEntries = yield* src.listEntries();
  const memberEntries = allEntries.filter((e) => e.ns === "member");
  const roster = resolveRoster(memberEntries, srcProfile.founderMemberId, []);
  const resolvePubKey = (memberId: ProfileMemberId) =>
    roster.identities.get(memberId)?.signPubKeyB64 ?? null;

  for (const entry of allEntries) {
    for (const hash of entry.blobHashes) {
      const bytes = yield* src.getBlob(hash);
      if (bytes !== null) {
        yield* dst.putBlob(bytes, entry.hlcWall);
      }
    }
  }
  const wallNowMs = yield* Clock.currentTimeMillis;
  yield* dst.mergeBatch(memberEntries, { wallNowMs, resolveSignPubKey: resolvePubKey });
  yield* dst.mergeBatch(
    allEntries.filter((e) => e.ns !== "member"),
    { wallNowMs, resolveSignPubKey: resolvePubKey },
  );
});

describe("ProfileSyncService", () => {
  it.effect(
    "createProfile -> prepareJoin -> admitMember -> completeJoin adopts fleet without clobbering and rejects duplicate environmentId",
    () =>
      Effect.gen(function* () {
        const nodeA = yield* makeNode({
          environmentId: "env-macbook",
          label: "MacBook Pro",
          initialSettings: {
            ...DEFAULT_SERVER_SETTINGS,
            ghqCloneLayout: true,
            defaultAutoPull: true,
          },
          rawStoredSettings: {
            ghqCloneLayout: true,
            defaultAutoPull: true,
          },
        });

        // Before creating a profile, status cleanly reports enabled: false, profileId: null.
        const emptyStatus = yield* nodeA.sync.status();
        expect(emptyStatus.enabled).toBe(false);
        expect(emptyStatus.profileId).toBeNull();

        const created = yield* nodeA.sync.createProfile({ profileName: "Personal Fleet" });
        expect(created.enabled).toBe(true);
        expect(created.profileName).toBe("Personal Fleet");
        expect(created.memberCount).toBe(1);

        // Node B has colliding ghqCloneLayout=false and local-only reviewGuidesEnabled=true.
        const nodeB = yield* makeNode({
          environmentId: "env-linux-box",
          label: "Linux Workstation",
          initialSettings: {
            ...DEFAULT_SERVER_SETTINGS,
            ghqCloneLayout: false,
            reviewGuidesEnabled: true,
          },
          rawStoredSettings: {
            ghqCloneLayout: false,
            reviewGuidesEnabled: true,
          },
        });

        const candidate = yield* nodeB.sync.prepareJoin();
        const bundle = yield* nodeA.sync.admitMember({ candidate });

        // Duplicate environmentId must be rejected on admitMember.
        const dupErr = yield* nodeA.sync
          .admitMember({
            candidate: {
              ...candidate,
              memberId: "mem-duplicate-attempt" as ProfileMemberId,
            },
          })
          .pipe(Effect.flip);
        expect(dupErr.reason).toBe("duplicate_environment");

        const joinedStatus = yield* nodeB.sync.completeJoin(bundle, { keepLocalOverrides: false });
        expect(joinedStatus.enabled).toBe(true);
        expect(joinedStatus.profileId).toBe(created.profileId);
        expect(joinedStatus.memberCount).toBe(2);

        // Clean join (keepLocalOverrides: false): Node B drops its separate per-machine
        // overrides and adopts the shared profile cleanly (ghqCloneLayout=true, defaultAutoPull=true,
        // and unlisted shared reviewGuidesEnabled reset back to default false).
        const overridesB = yield* nodeB.sync.listMachineOverrides();
        expect(overridesB).toEqual([]);
        expect(nodeB.getSettings().ghqCloneLayout).toBe(true);
        expect(nodeB.getSettings().defaultAutoPull).toBe(true);
        expect(nodeB.getSettings().reviewGuidesEnabled).toBe(false);

        const fleetGhqOnB = yield* nodeB.ledger.getEntry("settings", "ghqCloneLayout");
        expect(fleetGhqOnB?.originMemberId).toBe(created.memberId);
        const fleetReviewOnB = yield* nodeB.ledger.getEntry("settings", "reviewGuidesEnabled");
        expect(fleetReviewOnB).toBeNull();
      }),
  );

  it.effect(
    "completeJoin with omitted keepLocalOverrides (older mobile wire-compat) preserves local collisions and resetAllToShared removes them cleanly",
    () =>
      Effect.gen(function* () {
        const nodeA = yield* makeNode({
          environmentId: "env-mac-keep-a",
          label: "Mac A",
          initialSettings: {
            ...DEFAULT_SERVER_SETTINGS,
            ghqCloneLayout: true,
            defaultAutoPull: true,
          },
          rawStoredSettings: {
            ghqCloneLayout: true,
            defaultAutoPull: true,
          },
        });
        yield* nodeA.sync.createProfile({ profileName: "Override Test" });

        const nodeB = yield* makeNode({
          environmentId: "env-mac-keep-b",
          label: "Mac B",
          initialSettings: {
            ...DEFAULT_SERVER_SETTINGS,
            ghqCloneLayout: false,
            reviewGuidesEnabled: true,
          },
          rawStoredSettings: {
            ghqCloneLayout: false,
            reviewGuidesEnabled: true,
          },
        });
        const candidate = yield* nodeB.sync.prepareJoin();
        const bundle = yield* nodeA.sync.admitMember({ candidate });
        // Omitting keepLocalOverrides preserves legacy adopt-with-overrides for older mobile store builds.
        yield* nodeB.sync.completeJoin(bundle);

        const overridesBefore = yield* nodeB.sync.listMachineOverrides();
        expect(overridesBefore.some((o) => o.ns === "settings" && o.key === "ghqCloneLayout")).toBe(
          true,
        );
        expect(nodeB.getSettings().ghqCloneLayout).toBe(false);
        expect(nodeB.getSettings().defaultAutoPull).toBe(true);

        const statusBefore = yield* nodeB.sync.status();
        expect(statusBefore.machineOverrideCount).toBeGreaterThan(0);

        const resetResult = yield* nodeB.sync.resetAllToShared();
        expect(resetResult.clearedCount).toBeGreaterThan(0);
        expect(yield* nodeB.sync.listMachineOverrides()).toEqual([]);
        expect(nodeB.getSettings().ghqCloneLayout).toBe(true);

        const statusAfter = yield* nodeB.sync.status();
        expect(statusAfter.machineOverrideCount).toBe(0);
      }),
  );

  it.effect(
    "setCredentialSync toggles E2EE credential sync and updates status.syncCredentials",
    () =>
      Effect.gen(function* () {
        const nodeA = yield* makeNode({
          environmentId: "env-cred-toggle",
          label: "Mac Mini",
        });
        const created = yield* nodeA.sync.createProfile({
          profileName: "Cred Toggle Fleet",
          syncCredentials: true,
        });
        expect(created.syncCredentials).toBe(true);

        const disabled = yield* nodeA.sync.setCredentialSync({ enabled: false });
        expect(disabled.enabled).toBe(false);
        expect((yield* nodeA.sync.status()).syncCredentials).toBe(false);

        const reenabled = yield* nodeA.sync.setCredentialSync({ enabled: true });
        expect(reenabled.enabled).toBe(true);
        expect((yield* nodeA.sync.status()).syncCredentials).toBe(true);
      }),
  );

  it.effect(
    "enforces Class B exec_hash approval match before materializing synced MCP servers",
    () =>
      Effect.gen(function* () {
        const nodeA = yield* makeNode({
          environmentId: "env-a",
          label: "Host A",
          initialSettings: {
            ...DEFAULT_SERVER_SETTINGS,
            mcpServers: {
              ["linear" as McpServerName]: {
                enabled: true,
                transport: {
                  type: "http",
                  url: "https://mcp.linear.app/sse",
                  headers: [],
                },
              },
            },
          },
          rawStoredSettings: {
            mcpServers: {
              linear: {
                enabled: true,
                transport: { type: "http", url: "https://mcp.linear.app/sse", headers: [] },
              },
            },
          },
        });
        const nodeB = yield* makeNode({ environmentId: "env-b", label: "Host B" });

        yield* nodeA.sync.createProfile({ profileName: "Approval Test" });
        const candB = yield* nodeB.sync.prepareJoin();
        const bundle = yield* nodeA.sync.admitMember({ candidate: candB });
        yield* nodeB.sync.completeJoin(bundle, { trustAdmitter: false });

        // Node B holds linear MCP for explicit human approval — NOT materialized yet!
        expect(nodeB.getSettings().mcpServers["linear" as McpServerName]).toBeUndefined();
        const pending = yield* nodeB.sync.pendingApprovals();
        const mcpPending = pending.find((p) => p.ns === "mcp" && p.key === "linear");
        expect(mcpPending).toBeDefined();

        // Wrong execHash MUST fail with approval_mismatch.
        const mismatchErr = yield* nodeB.sync
          .approve({ ns: "mcp", key: "linear", execHash: "0".repeat(64) })
          .pipe(Effect.flip);
        expect(mismatchErr.reason).toBe("approval_mismatch");
        expect(nodeB.getSettings().mcpServers["linear" as McpServerName]).toBeUndefined();

        // Exact execHash approves and materializes immediately.
        yield* nodeB.sync.approve({
          ns: "mcp",
          key: "linear",
          execHash: mcpPending!.execHash,
        });
        expect(nodeB.getSettings().mcpServers["linear" as McpServerName]).toBeDefined();
        expect(
          (yield* nodeB.sync.pendingApprovals()).find((p) => p.ns === "mcp" && p.key === "linear"),
        ).toBeUndefined();
      }),
  );

  it.effect(
    "enforces unslop trustSkillOrigin guards (refused on new install and under ManagedPolicy), auto-accepts updates, and supports rollbackSkill",
    () =>
      Effect.gen(function* () {
        const nodeA = yield* makeNode({ environmentId: "env-a", label: "Author" });
        const nodeB = yield* makeNode({ environmentId: "env-b", label: "Receiver" });
        const nodePolicyBlocked = yield* makeNode({
          environmentId: "env-policy",
          label: "Managed Receiver",
          managedPolicyDoc: {
            schemaVersion: 1,
            organization: "StrictCorp",
            limits: { sync: { allowSkillAutoAccept: false } },
          },
        });

        const statusA = yield* nodeA.sync.createProfile({ profileName: "Skills Fleet" });
        const bundleB = yield* nodeA.sync.admitMember({
          candidate: yield* nodeB.sync.prepareJoin(),
        });
        const bundleP = yield* nodeA.sync.admitMember({
          candidate: yield* nodePolicyBlocked.sync.prepareJoin(),
        });
        yield* nodeB.sync.completeJoin(bundleB, { trustAdmitter: false });
        yield* nodePolicyBlocked.sync.completeJoin(bundleP);

        const blobV1 = UTF8_ENCODER.encode("# Skill v1");
        const hashV1 = sha256Hex(blobV1);
        const skillV1: SyncedSkillPayload = {
          slug: "refactor-bot",
          contentHash: hashV1,
          manifest: [{ path: "SKILL.md", sha256: hashV1, exec: false }],
        };
        yield* nodeA.sync.publishLocalSkillChange({
          source: "watcher_scan",
          storeReadable: true,
          previousCount: 0,
          skills: [{ slug: "refactor-bot", payload: skillV1, blobs: new Map([[hashV1, blobV1]]) }],
          deletedSlugs: [],
        });

        yield* syncLedgerEntries(nodeA.ledger, nodeB.ledger);
        yield* syncLedgerEntries(nodeA.ledger, nodePolicyBlocked.ledger);

        // Cannot trustSkillOrigin before manually approving the skill once!
        const newInstallTrustErr = yield* nodeB.sync
          .trustSkillOrigin({
            skillSlug: "refactor-bot",
            originMemberId: statusA.memberId!,
            enabled: true,
          })
          .pipe(Effect.flip);
        expect(newInstallTrustErr.reason).toBe("approval_not_found");

        // Manually approve v1 on both receivers.
        const pendingB = (yield* nodeB.sync.pendingApprovals()).find(
          (p) => p.ns === "skill" && p.key === "refactor-bot",
        )!;
        yield* nodeB.sync.approve({
          ns: "skill",
          key: "refactor-bot",
          execHash: pendingB.execHash,
        });
        yield* nodePolicyBlocked.sync.approve({
          ns: "skill",
          key: "refactor-bot",
          execHash: pendingB.execHash,
        });
        expect(nodeB.appliedSkills.at(-1)?.contentHash).toBe(hashV1);

        // ManagedPolicy allowSkillAutoAccept=false refuses trustSkillOrigin.
        const policyRefusedErr = yield* nodePolicyBlocked.sync
          .trustSkillOrigin({
            skillSlug: "refactor-bot",
            originMemberId: statusA.memberId!,
            enabled: true,
          })
          .pipe(Effect.flip);
        expect(policyRefusedErr.reason).toBe("policy_denied");

        // Unmanaged Node B opts into skill auto-accept for Author's signing key.
        yield* nodeB.sync.trustSkillOrigin({
          skillSlug: "refactor-bot",
          originMemberId: statusA.memberId!,
          enabled: true,
        });

        // Author publishes v2 -> synced to Node B -> reconcileNow auto-accepts v2!
        const blobV2 = UTF8_ENCODER.encode("# Skill v2 improved");
        const hashV2 = sha256Hex(blobV2);
        const skillV2: SyncedSkillPayload = {
          slug: "refactor-bot",
          contentHash: hashV2,
          manifest: [{ path: "SKILL.md", sha256: hashV2, exec: false }],
        };
        yield* nodeA.sync.publishLocalSkillChange({
          source: "watcher_scan",
          storeReadable: true,
          previousCount: 1,
          skills: [{ slug: "refactor-bot", payload: skillV2, blobs: new Map([[hashV2, blobV2]]) }],
          deletedSlugs: [],
        });

        yield* syncLedgerEntries(nodeA.ledger, nodeB.ledger);
        yield* nodeB.sync.reconcileNow();
        expect(nodeB.appliedSkills.at(-1)?.contentHash).toBe(hashV2);

        // Rollback restores v1 snapshot immediately!
        yield* nodeB.sync.rollbackSkill({ skillSlug: "refactor-bot" });
        expect(nodeB.appliedSkills.at(-1)?.contentHash).toBe(hashV1);
      }),
  );

  it.effect(
    "removeMember preserves keepAdmitted children, re-authors entries + tombstones, purges removed origin, and invokes session revocation hook",
    () =>
      Effect.gen(function* () {
        const revokedCalls: Array<{
          readonly memberId: ProfileMemberId;
          readonly environmentId: EnvironmentId | undefined;
        }> = [];
        const nodeA = yield* makeNode({
          environmentId: "env-a",
          label: "Founder A",
          options: {
            onRevokeMemberAccess: (info) =>
              Effect.sync(() => {
                revokedCalls.push(info);
              }),
          },
        });
        const nodeB = yield* makeNode({ environmentId: "env-b", label: "Member B" });
        const nodeC = yield* makeNode({ environmentId: "env-c", label: "Member C" });

        const statusA = yield* nodeA.sync.createProfile({ profileName: "Revocation Test" });
        const candB = yield* nodeB.sync.prepareJoin();
        const bundleB = yield* nodeA.sync.admitMember({ candidate: candB });
        const statusB = yield* nodeB.sync.completeJoin(bundleB);

        const candC = yield* nodeC.sync.prepareJoin();
        const bundleC = yield* nodeB.sync.admitMember({ candidate: candC });
        const statusC = yield* nodeC.sync.completeJoin(bundleC);

        // Member B authors a live instruction and a memory tombstone.
        yield* nodeB.sync.publishLocalSharedInstruction({ scope: "shared", text: "From B" });
        yield* nodeB.sync.publishLocalMemoryChange({
          scope: MemoryScopeId.make("global"),
          name: "obsolete",
          note: null,
        });
        yield* syncLedgerEntries(nodeB.ledger, nodeA.ledger);

        const removed = yield* nodeA.sync.removeMember({
          memberId: statusB.memberId!,
          keepAdmitted: [statusC.memberId!],
          reason: "laptop sold",
        });

        expect(removed.reauthoredCount).toBeGreaterThanOrEqual(2);
        expect(revokedCalls).toEqual([
          { memberId: statusB.memberId!, environmentId: EnvironmentId.make("env-b") },
        ]);

        const membersAfter = yield* nodeA.sync.members();
        expect(membersAfter.find((m) => m.memberId === statusB.memberId)?.status).toBe("removed");
        expect(membersAfter.find((m) => m.memberId === statusC.memberId)?.status).toBe("active");

        // Re-authored entries belong to Founder A and preserve tombstones (deleted=1).
        const instrEntry = yield* nodeA.ledger.getEntry("instructions", "shared");
        const tombEntry = yield* nodeA.ledger.getEntry("memory", "global/obsolete");
        expect(instrEntry?.originMemberId).toBe(statusA.memberId);
        expect(tombEntry?.originMemberId).toBe(statusA.memberId);
        expect(tombEntry?.deleted).toBe(1);
      }),
  );

  it.effect(
    "resolveDispute writes ONLY to local_decisions (never ledger entries) and ScheduledTaskReconcileGate releases on reconcileNow",
    () =>
      Effect.gen(function* () {
        const nodeA = yield* makeNode({ environmentId: "env-a", label: "Host A" });
        const gateLayer = makeReconcileGateLayer.pipe(
          Layer.provide(Layer.succeed(ProfileSyncService, nodeA.sync)),
        );

        // Not in profile: gate is immediately reconciled.
        const gateBeforeProfile = yield* Effect.flatMap(
          ScheduledTaskService.ScheduledTaskReconcileGate,
          (g) => g.isReconciled,
        ).pipe(Effect.provide(gateLayer));
        expect(gateBeforeProfile).toBe(true);

        yield* nodeA.sync.createProfile({ profileName: "Gate & Dispute" });

        // Before first reconcile: gate is not reconciled.
        const gateBeforeReconcile = yield* Effect.flatMap(
          ScheduledTaskService.ScheduledTaskReconcileGate,
          (g) => g.isReconciled,
        ).pipe(Effect.provide(gateLayer));
        expect(gateBeforeReconcile).toBe(false);

        // resolveDispute writes strictly to local_decisions, leaving ledger entries untouched.
        const entryCountBefore = (yield* nodeA.ledger.listEntries()).length;
        yield* nodeA.sync.resolveDispute({
          targetMemberId: "mem-other" as ProfileMemberId,
          decision: "keep",
        });
        expect((yield* nodeA.ledger.listEntries()).length).toBe(entryCountBefore);
        const decision = yield* nodeA.ledger.getLocalDecision("mutual_removal", "mem-other");
        expect(decision?.decision).toBe("reject");

        // After reconcileNow(): ScheduledTaskReconcileGate releases.
        yield* nodeA.sync.reconcileNow();
        const gateAfterReconcile = yield* Effect.flatMap(
          ScheduledTaskService.ScheduledTaskReconcileGate,
          (g) => g.isReconciled,
        ).pipe(Effect.provide(gateLayer));
        expect(gateAfterReconcile).toBe(true);
      }),
  );

  it.effect(
    "supports encrypted backup roundtrip (requiring Class B re-approval), startCleanEpoch, clientPrefs validation, relay SSRF/policy checks, and leaveProfile",
    () =>
      Effect.gen(function* () {
        const nodeA = yield* makeNode({
          environmentId: "env-a",
          label: "Backup Source",
          initialSettings: {
            ...DEFAULT_SERVER_SETTINGS,
            ghqCloneLayout: true,
            mcpServers: {
              ["backup-mcp" as McpServerName]: {
                enabled: true,
                transport: { type: "stdio", command: "npx", args: ["-y", "demo"], env: [] },
              },
            },
          },
          rawStoredSettings: {
            ghqCloneLayout: true,
            mcpServers: {
              "backup-mcp": {
                enabled: true,
                transport: { type: "stdio", command: "npx", args: ["-y", "demo"], env: [] },
              },
            },
          },
        });
        const statusA = yield* nodeA.sync.createProfile({ profileName: "Backup Fleet" });

        // Client prefs: shared keys succeed, security-denylisted keys fail invalid_input.
        yield* nodeA.sync.writeClientPrefs({
          entries: [
            { key: "diffLayout", value: "split" },
            { key: "wordWrap", value: true },
          ],
        });
        const prefs = yield* nodeA.sync.readClientPrefs();
        expect(prefs.entries.diffLayout?.value).toBe("split");
        expect(prefs.entries.wordWrap?.value).toBe(true);
        const deniedPrefErr = yield* nodeA.sync
          .writeClientPrefs({ entries: [{ key: "remoteDesktopHostEnabled", value: true }] })
          .pipe(Effect.flip);
        expect(deniedPrefErr.reason).toBe("invalid_input");

        // S3 relay SSRF protection blocks loopback/private endpoints.
        const ssrfErr = yield* nodeA.sync
          .configureRelay({
            config: {
              kind: "s3",
              enabled: true,
              endpoint: "https://127.0.0.1:9000",
              bucket: "b",
              region: "us-east-1",
              prefix: "",
              forcePathStyle: true,
            },
          })
          .pipe(Effect.flip);
        expect(ssrfErr.reason).toBe("relay_error");

        // Export & import encrypted backup onto a fresh node.
        const exported = yield* nodeA.sync.exportBackup({ passphrase: "correct-horse-battery" });
        expect(exported.entryCount).toBeGreaterThan(0);

        const nodeRestored = yield* makeNode({ environmentId: "env-restored", label: "Restored" });
        const imported = yield* nodeRestored.sync.importBackup({
          bytesBase64: exported.bytesBase64,
          passphrase: "correct-horse-battery",
        });
        expect(imported.profileId).not.toBe(statusA.profileId);
        // Class A materialized automatically; Class B MCP awaits re-approval after restore!
        expect(nodeRestored.getSettings().ghqCloneLayout).toBe(true);
        expect(
          nodeRestored.getSettings().mcpServers["backup-mcp" as McpServerName],
        ).toBeUndefined();
        expect(
          (yield* nodeRestored.sync.pendingApprovals()).some(
            (p) => p.ns === "mcp" && p.key === "backup-mcp",
          ),
        ).toBe(true);

        // startCleanEpoch rotates profileId cleanly.
        const epoch = yield* nodeA.sync.startCleanEpoch({ profileName: "Clean Epoch" });
        expect(epoch.profileId).not.toBe(statusA.profileId);
        expect((yield* nodeA.sync.status()).profileName).toBe("Clean Epoch");

        // leaveProfile detaches cleanly and clears active status.
        yield* nodeA.sync.leaveProfile({ flattenToLocal: true });
        const afterLeave = yield* nodeA.sync.status();
        expect(afterLeave.enabled).toBe(false);
        expect(afterLeave.profileId).toBeNull();
      }),
  );

  it.effect("enforces ManagedPolicy allowRelay=false on configureRelay", () =>
    Effect.gen(function* () {
      const node = yield* makeNode({
        environmentId: "env-no-relay",
        label: "No Relay",
        managedPolicyDoc: {
          schemaVersion: 1,
          organization: "NoRelayCorp",
          limits: { sync: { allowRelay: false } },
        },
      });
      yield* node.sync.createProfile({ profileName: "Corp Profile" });
      const err = yield* node.sync
        .configureRelay({
          config: { kind: "folder", enabled: true, localPath: "/tmp/sync-relay" },
        })
        .pipe(Effect.flip);
      expect(err.reason).toBe("policy_denied");
    }),
  );

  it("SyncToolkit exposes strictly the 4 read-only + reconcile tools and zero approval/membership mutation tools", () => {
    const toolNames = Object.keys(SyncToolkit.tools).sort();
    expect(toolNames).toEqual([
      "sync_members",
      "sync_pending_approvals",
      "sync_reconcile",
      "sync_status",
    ]);
  });

  it.effect(
    "coalesces inbound getTransportContext() merges into one projection, skips echo loops without dropping concurrent user edits, and populates member.transport",
    () =>
      Effect.gen(function* () {
        const nodeA = yield* makeNode({
          environmentId: "env-a",
          label: "Host A",
          initialSettings: { ...DEFAULT_SERVER_SETTINGS, ghqCloneLayout: false },
        });
        const statusA = yield* nodeA.sync.createProfile({ profileName: "Echo Guard Fleet" });

        let echoPublishedCount = -1;
        let concurrentEditPublishedCount = -1;
        let applyHookCount = 0;
        let nodeBSyncRef: ProfileSyncService["Service"] | null = null;
        let nodeBSettings: ServerSettings = DEFAULT_SERVER_SETTINGS;
        const coalescedProjected = yield* Deferred.make<void>();

        const nodeB = yield* makeNode({
          environmentId: "env-b",
          label: "Host B",
          initialSettings: DEFAULT_SERVER_SETTINGS,
          options: {
            hooks: {
              getServerSettings: () => Effect.succeed(nodeBSettings),
              applyServerSettings: (next) =>
                Effect.gen(function* () {
                  applyHookCount += 1;
                  nodeBSettings = next;
                  if (nodeBSyncRef !== null && next.ghqCloneLayout === true) {
                    // Identical echo is a content-equality no-op (0 published) without global suppression.
                    const echoRes = yield* nodeBSyncRef
                      .publishLocalSettingsChange({
                        userSettings: next,
                        explicitlyChangedKeys: new Set(["ghqCloneLayout"]),
                      })
                      .pipe(Effect.orElseSucceed(() => ({ publishedCount: -99 })));
                    echoPublishedCount = echoRes.publishedCount;

                    // Concurrent distinct user edit during projection MUST succeed (never silently dropped!).
                    const concurrentRes = yield* nodeBSyncRef
                      .publishLocalSettingsChange({
                        userSettings: { ...next, reviewGuidesEnabled: true },
                        explicitlyChangedKeys: new Set(["reviewGuidesEnabled"]),
                      })
                      .pipe(Effect.orElseSucceed(() => ({ publishedCount: -99 })));
                    concurrentEditPublishedCount = concurrentRes.publishedCount;
                    yield* Deferred.succeed(coalescedProjected, undefined);
                  }
                }),
            },
          },
        });
        nodeBSyncRef = nodeB.sync;

        const candidate = yield* nodeB.sync.prepareJoin();
        const bundle = yield* nodeA.sync.admitMember({ candidate });
        yield* nodeB.sync.completeJoin(bundle);
        const callsAfterJoin = applyHookCount;

        // Node A publishes two settings; merge both individually via Node B's inbound transport context.
        yield* nodeA.sync.publishLocalSettingsChange({
          userSettings: {
            ...DEFAULT_SERVER_SETTINGS,
            ghqCloneLayout: true,
            defaultAutoPull: true,
          },
          explicitlyChangedKeys: new Set(["ghqCloneLayout", "defaultAutoPull"]),
        });
        const entryGhq = yield* nodeA.ledger.getEntry("settings", "ghqCloneLayout");
        const entryPull = yield* nodeA.ledger.getEntry("settings", "defaultAutoPull");
        expect(entryGhq).not.toBeNull();
        expect(entryPull).not.toBeNull();

        const transportCtx = yield* nodeB.sync.getTransportContext();
        expect(transportCtx).not.toBeNull();
        const memberEntries = yield* nodeA.ledger.listEntries("member");
        const roster = resolveRoster(memberEntries, statusA.memberId!, []);
        const wallNowMs = yield* Clock.currentTimeMillis;
        const resolveSignPubKey = (memberId: ProfileMemberId) =>
          roster.identities.get(memberId)?.signPubKeyB64 ?? null;

        yield* transportCtx!.ledger.mergeEntry(entryGhq!, { wallNowMs, resolveSignPubKey });
        yield* transportCtx!.ledger.mergeEntry(entryPull!, { wallNowMs, resolveSignPubKey });

        // Inbound merges coalesce rather than projecting synchronously on every entry.
        expect(applyHookCount).toBe(callsAfterJoin);

        // Advancing past the 150ms coalesce window runs ONE single incremental projection for both entries.
        yield* TestClock.adjust("200 millis");
        yield* Deferred.await(coalescedProjected);
        expect(applyHookCount).toBe(callsAfterJoin + 1);
        expect(nodeBSettings.ghqCloneLayout).toBe(true);
        expect(nodeBSettings.defaultAutoPull).toBe(true);
        expect(echoPublishedCount).toBe(0);
        expect(concurrentEditPublishedCount).toBe(1);

        const entryOnB = yield* nodeB.ledger.getEntry("settings", "ghqCloneLayout");
        expect(entryOnB?.originMemberId).toBe(statusA.memberId);
        const concurrentEntryOnB = yield* nodeB.ledger.getEntry("settings", "reviewGuidesEnabled");
        expect(concurrentEntryOnB).not.toBeNull();

        const membersB = yield* nodeB.sync.members();
        const selfB = membersB.find((m) => m.isSelf);
        const peerA = membersB.find((m) => !m.isSelf);
        expect(selfB?.transport).toBe("direct");
        expect(peerA?.transport).toBe("offline");
      }),
  );

  it.effect(
    "emits tombstones for removed MCP servers & favorites without tombstoning unapproved remote Class B entries",
    () =>
      Effect.gen(function* () {
        const mcp1 = "mcp-one" as McpServerName;
        const mcp2 = "mcp-two" as McpServerName;
        const mcpLocalB = "mcp-b-only" as McpServerName;
        const claudeProv = ProviderInstanceId.make("claudeAgent");

        const initialA: ServerSettings = {
          ...DEFAULT_SERVER_SETTINGS,
          favorites: [{ provider: claudeProv, model: "claude-sonnet" }],
          mcpServers: {
            [mcp1]: {
              enabled: true,
              transport: { type: "stdio", command: "npx", args: ["-y", "one"], env: [] },
            },
            [mcp2]: {
              enabled: true,
              transport: { type: "stdio", command: "npx", args: ["-y", "two"], env: [] },
            },
          },
        };
        const nodeA = yield* makeNode({
          environmentId: "env-a",
          label: "Host A",
          initialSettings: initialA,
          rawStoredSettings: {
            favorites: initialA.favorites,
            mcpServers: initialA.mcpServers,
          },
        });
        yield* nodeA.sync.createProfile({ profileName: "Tombstone Fleet" });

        const nodeB = yield* makeNode({ environmentId: "env-b", label: "Host B" });
        const candidate = yield* nodeB.sync.prepareJoin();
        const bundle = yield* nodeA.sync.admitMember({ candidate });
        yield* nodeB.sync.completeJoin(bundle, { trustAdmitter: false });
        yield* syncLedgerEntries(nodeA.ledger, nodeB.ledger);

        // Node B has NOT approved mcp1/mcp2. Publishing mcpLocalB on B must NOT tombstone A's unapproved mcp1/mcp2.
        yield* nodeB.sync.publishLocalSettingsChange({
          userSettings: {
            ...DEFAULT_SERVER_SETTINGS,
            mcpServers: {
              [mcpLocalB]: {
                enabled: true,
                transport: { type: "stdio", command: "npx", args: ["-y", "b"], env: [] },
              },
            },
          },
          explicitlyChangedKeys: new Set(["mcpServers"]),
        });
        expect((yield* nodeB.ledger.getEntry("mcp", mcp1))?.deleted).toBe(0);
        expect((yield* nodeB.ledger.getEntry("mcp-switch", mcp1))?.deleted).toBe(0);

        // Node A removes mcp1 and clears favorites -> explicit deleted=1 tombstones authored.
        yield* nodeA.sync.publishLocalSettingsChange({
          userSettings: {
            ...initialA,
            favorites: [],
            mcpServers: { [mcp2]: initialA.mcpServers[mcp2]! },
          },
          explicitlyChangedKeys: new Set(["mcpServers", "favorites"]),
        });
        expect((yield* nodeA.ledger.getEntry("mcp", mcp1))?.deleted).toBe(1);
        expect((yield* nodeA.ledger.getEntry("mcp-switch", mcp1))?.deleted).toBe(1);
        expect((yield* nodeA.ledger.getEntry("mcp", mcp2))?.deleted).toBe(0);
        expect(
          (yield* nodeA.ledger.getEntry("model-favorite", `${claudeProv}/claude-sonnet`))?.deleted,
        ).toBe(1);
      }),
  );

  it.effect(
    "resets relay cursors & peer head state when configureRelay target changes and exposes relay config fields in status()",
    () =>
      Effect.gen(function* () {
        const node = yield* makeNode({ environmentId: "env-relay", label: "Relay Host" });
        yield* node.sync.createProfile({ profileName: "Relay Reset" });

        const first = yield* node.sync.configureRelay({
          config: { kind: "folder", enabled: true, localPath: "/tmp/relay-target-1" },
        });
        expect(first.relay?.kind).toBe("folder");
        expect(first.relay?.localPath).toBe("/tmp/relay-target-1");
        expect((yield* node.sync.status()).relay?.localPath).toBe("/tmp/relay-target-1");

        // Seed stale relay cursors and a relay_head_fork attention item for the old target.
        const selfCursorKey = "__relay_self__" as ProfileMemberId;
        const peerId = "mem-peer-1" as ProfileMemberId;
        yield* node.ledger.setCursor(selfCursorKey, 42);
        yield* node.ledger.upsertRelayPeerState({
          memberId: peerId,
          lastSeenHeadSeq: 7,
          lastSeenHeadHash: "deadbeef",
          lastSeenAt: 1_760_000_000_000,
        });
        yield* node.ledger.upsertAttention({
          id: `relay_head_fork:${peerId}:7`,
          ns: "member",
          key: `${peerId}/replica`,
          kind: "duplicate_replica",
          detailJson: "{}",
          createdAt: "2026-10-15T12:00:00.000Z",
        });

        // Switching relay localPath resets cursors, peer head state, and stale fork attention.
        const second = yield* node.sync.configureRelay({
          config: { kind: "folder", enabled: true, localPath: "/tmp/relay-target-2" },
        });
        expect(second.relay?.localPath).toBe("/tmp/relay-target-2");
        expect(yield* node.ledger.getCursor(selfCursorKey)).toBe(0);
        expect((yield* node.ledger.getRelayPeerState(peerId))?.lastSeenHeadSeq).toBe(0);
        expect(
          (yield* node.ledger.listAttention()).some((row) => row.id.startsWith("relay_head_fork:")),
        ).toBe(false);
      }),
  );

  it.effect(
    "enforces ManagedPolicy sync.enabled=false on publishLocal* & writeClientPrefs, keeps skill rollback local, and checks originReplicaId in discardFutureEntry",
    () =>
      Effect.gen(function* () {
        // Policy sync.enabled=false blocks writeClientPrefs and publishLocal* calls.
        const deniedNode = yield* makeNode({
          environmentId: "env-policy-off",
          label: "Policy Off",
          managedPolicyDoc: {
            schemaVersion: 1,
            organization: "LockedCorp",
            limits: { sync: { enabled: false } },
          },
        });
        const prefErr = yield* deniedNode.sync
          .writeClientPrefs({ entries: [{ key: "diffLayout", value: "split" }] })
          .pipe(Effect.flip);
        expect(prefErr.reason).toBe("policy_denied");
        expect(
          (yield* deniedNode.sync.publishLocalSettingsChange({
            userSettings: { ...DEFAULT_SERVER_SETTINGS, defaultAutoPull: true },
            explicitlyChangedKeys: new Set(["defaultAutoPull"]),
          })).publishedCount,
        ).toBe(0);

        // Local-only skill rollback & no skill echo/laundering.
        const nodeA = yield* makeNode({ environmentId: "env-skill-a", label: "Skill A" });
        const statusA = yield* nodeA.sync.createProfile({ profileName: "Skill Rollback" });
        const nodeB = yield* makeNode({ environmentId: "env-skill-b", label: "Skill B" });
        const candidate = yield* nodeB.sync.prepareJoin();
        const bundle = yield* nodeA.sync.admitMember({ candidate });
        yield* nodeB.sync.completeJoin(bundle, { trustAdmitter: false });

        const makeSkill = (
          content: string,
        ): {
          readonly payload: SyncedSkillPayload;
          readonly blobs: ReadonlyMap<string, Uint8Array>;
        } => {
          const bytes = UTF8_ENCODER.encode(content);
          const hash = sha256Hex(bytes);
          return {
            payload: {
              slug: "deploy-helper",
              manifest: [{ path: "SKILL.md", sha256: hash, exec: false }],
              contentHash: hash,
            },
            blobs: new Map([[hash, bytes]]),
          };
        };

        const v1 = makeSkill("# Deploy v1");
        yield* nodeA.sync.publishLocalSkillChange({
          source: "watcher_scan",
          storeReadable: true,
          previousCount: 0,
          skills: [{ slug: "deploy-helper", payload: v1.payload, blobs: v1.blobs }],
          deletedSlugs: [],
        });
        yield* syncLedgerEntries(nodeA.ledger, nodeB.ledger);
        const pendingV1 = (yield* nodeB.sync.pendingApprovals()).find(
          (p) => p.ns === "skill" && p.key === "deploy-helper",
        );
        expect(pendingV1).toBeDefined();
        yield* nodeB.sync.approve({
          ns: "skill",
          key: "deploy-helper",
          execHash: pendingV1!.execHash,
        });

        // Echoing A's v1 skill from B must NOT re-author under B's memberId.
        const echoRes = yield* nodeB.sync.publishLocalSkillChange({
          source: "watcher_scan",
          storeReadable: true,
          previousCount: 1,
          skills: [{ slug: "deploy-helper", payload: v1.payload, blobs: v1.blobs }],
          deletedSlugs: [],
        });
        expect(echoRes.publishedCount).toBe(0);
        expect((yield* nodeB.ledger.getEntry("skill", "deploy-helper"))?.originMemberId).toBe(
          statusA.memberId,
        );

        // Update to v2, approve on B, then rollbackSkill on B -> stays strictly local.
        const v2 = makeSkill("# Deploy v2");
        yield* nodeA.sync.publishLocalSkillChange({
          source: "watcher_scan",
          storeReadable: true,
          previousCount: 1,
          skills: [{ slug: "deploy-helper", payload: v2.payload, blobs: v2.blobs }],
          deletedSlugs: [],
        });
        yield* syncLedgerEntries(nodeA.ledger, nodeB.ledger);
        const pendingV2 = (yield* nodeB.sync.pendingApprovals()).find(
          (p) => p.ns === "skill" && p.key === "deploy-helper",
        );
        expect(pendingV2).toBeDefined();
        yield* nodeB.sync.approve({
          ns: "skill",
          key: "deploy-helper",
          execHash: pendingV2!.execHash,
        });

        yield* nodeB.sync.rollbackSkill({ skillSlug: "deploy-helper" });
        // Ledger still has A's v2 entry (rollback did not push fleet-wide), and watcher scan of v1 is suppressed.
        expect((yield* nodeB.ledger.getEntry("skill", "deploy-helper"))?.originMemberId).toBe(
          statusA.memberId,
        );
        const postRollbackRes = yield* nodeB.sync.publishLocalSkillChange({
          source: "watcher_scan",
          storeReadable: true,
          previousCount: 1,
          skills: [{ slug: "deploy-helper", payload: v1.payload, blobs: v1.blobs }],
          deletedSlugs: [],
        });
        expect(postRollbackRes.publishedCount).toBe(0);

        // discardFutureEntry for an older replica of self records local decision instead of withdrawing current replica seq.
        const nowMs = yield* Clock.currentTimeMillis;
        const keysB = yield* nodeB.crypto.ensureMemberKeys();
        const futureWall = nowMs + 60 * 60 * 1000;
        const authoredFuture = yield* nodeB.ledger.authorEntry({
          ns: "settings",
          key: "ghqCloneLayout",
          value: UTF8_ENCODER.encode("true"),
          wallNowMs: futureWall,
          signPrivDer: keysB.signPrivDer,
        });
        // Rotate B's local replica so the future entry now belongs to an older replicaId.
        yield* nodeB.ledger.rotateLocalReplica({
          newReplicaId: ProfileReplicaId.make("rep-rotated-b"),
        });
        expect(
          (yield* nodeB.sync.attentionItems()).some(
            (item) => item.kind === "future_clock" && item.key === "ghqCloneLayout",
          ),
        ).toBe(true);
        yield* nodeB.sync.discardFutureEntry({ ns: "settings", key: "ghqCloneLayout" });
        const localDecision = yield* nodeB.ledger.getLocalDecision(
          "discarded_future",
          "settings/ghqCloneLayout",
        );
        expect(localDecision).not.toBeNull();
        expect(localDecision?.decision).toContain(authoredFuture.originReplicaId);
        expect(
          (yield* nodeB.sync.attentionItems()).some(
            (item) => item.kind === "future_clock" && item.key === "ghqCloneLayout",
          ),
        ).toBe(false);
      }),
  );

  it.effect(
    "uses single-tx removeMemberAtomic, skips unchanged items on repeated reconcile, records real skill diff summaries, and ages out stale direct transport after 4 minutes",
    () =>
      Effect.gen(function* () {
        let removeMemberAtomicCalls = 0;
        let separateReauthorCalls = 0;
        let separatePurgeCalls = 0;

        const nodeA = yield* makeNode({
          environmentId: "env-r2-a",
          label: "Host A",
          initialSettings: { ...DEFAULT_SERVER_SETTINGS, ghqCloneLayout: true },
          rawStoredSettings: { ghqCloneLayout: true },
          wrapLedger: (inner) => ({
            ...inner,
            removeMemberAtomic: (input) => {
              removeMemberAtomicCalls += 1;
              return inner.removeMemberAtomic(input);
            },
            reauthorEntriesOf: (input) => {
              separateReauthorCalls += 1;
              return inner.reauthorEntriesOf(input);
            },
            purgeRemovedOriginEntries: (memberId) => {
              separatePurgeCalls += 1;
              return inner.purgeRemovedOriginEntries(memberId);
            },
          }),
        });
        const statusA = yield* nodeA.sync.createProfile({ profileName: "R2 Verification" });

        const nodeB = yield* makeNode({ environmentId: "env-r2-b", label: "Host B" });
        const candB = yield* nodeB.sync.prepareJoin();
        const bundleB = yield* nodeA.sync.admitMember({ candidate: candB });
        const statusB = yield* nodeB.sync.completeJoin(bundleB, { trustAdmitter: false });

        // Incremental projection: repeated reconcileNow({ force: true }) skips unchanged settings & skills.
        const settingsCallsAfterJoin = nodeB.getApplySettingsCalls();
        const idleReconcile = yield* nodeB.sync.reconcileNow({ force: false });
        expect(idleReconcile.appliedCount).toBe(0);
        expect(nodeB.getApplySettingsCalls()).toBe(settingsCallsAfterJoin);

        const forcedReconcile = yield* nodeB.sync.reconcileNow({ force: true });
        expect(forcedReconcile.appliedCount).toBe(0);
        expect(nodeB.getApplySettingsCalls()).toBe(settingsCallsAfterJoin);

        // Skill diff summary on manual approve and auto-accept.
        const f1v1 = UTF8_ENCODER.encode("# Skill v1");
        const h1v1 = sha256Hex(f1v1);
        const oldFile = UTF8_ENCODER.encode("old helper");
        const hOld = sha256Hex(oldFile);
        const skillV1: SyncedSkillPayload = {
          slug: "diff-skill",
          contentHash: sha256Hex(UTF8_ENCODER.encode("v1")),
          manifest: [
            { path: "SKILL.md", sha256: h1v1, exec: false },
            { path: "legacy.txt", sha256: hOld, exec: false },
          ],
        };
        yield* nodeA.sync.publishLocalSkillChange({
          source: "watcher_scan",
          storeReadable: true,
          previousCount: 0,
          skills: [
            {
              slug: "diff-skill",
              payload: skillV1,
              blobs: new Map([
                [h1v1, f1v1],
                [hOld, oldFile],
              ]),
            },
          ],
          deletedSlugs: [],
        });
        yield* syncLedgerEntries(nodeA.ledger, nodeB.ledger);
        const pV1 = (yield* nodeB.sync.pendingApprovals()).find((p) => p.key === "diff-skill")!;
        yield* nodeB.sync.approve({ ns: "skill", key: "diff-skill", execHash: pV1.execHash });
        expect(nodeB.appliedSkills).toHaveLength(1);

        // Repeated forced reconcile must NOT re-apply unchanged skill.
        yield* nodeB.sync.reconcileNow({ force: true });
        expect(nodeB.appliedSkills).toHaveLength(1);

        // v2: modifies SKILL.md, adds run.sh, keeps legacy.txt -> manual approve records diff summary.
        const f1v2 = UTF8_ENCODER.encode("# Skill v2");
        const h1v2 = sha256Hex(f1v2);
        const addedSh = UTF8_ENCODER.encode("#!/bin/sh\necho hi");
        const hSh = sha256Hex(addedSh);
        const skillV2: SyncedSkillPayload = {
          slug: "diff-skill",
          contentHash: sha256Hex(UTF8_ENCODER.encode("v2")),
          manifest: [
            { path: "SKILL.md", sha256: h1v2, exec: false },
            { path: "legacy.txt", sha256: hOld, exec: false },
            { path: "run.sh", sha256: hSh, exec: true },
          ],
        };
        yield* nodeA.sync.publishLocalSkillChange({
          source: "watcher_scan",
          storeReadable: true,
          previousCount: 1,
          skills: [
            {
              slug: "diff-skill",
              payload: skillV2,
              blobs: new Map([
                [h1v2, f1v2],
                [hOld, oldFile],
                [hSh, addedSh],
              ]),
            },
          ],
          deletedSlugs: [],
        });
        yield* syncLedgerEntries(nodeA.ledger, nodeB.ledger);
        const pV2 = (yield* nodeB.sync.pendingApprovals()).find((p) => p.key === "diff-skill")!;
        yield* nodeB.sync.approve({ ns: "skill", key: "diff-skill", execHash: pV2.execHash });

        const manualHistory = yield* nodeB.sync.history({
          kind: "settings",
          ns: "skill-rollback",
          key: "diff-skill",
        });
        expect(manualHistory.settings?.[0]?.diffSummary).toContain(
          "Approved: +1 added, ~1 modified, -0 removed",
        );
        expect(manualHistory.settings?.[0]?.diffSummary).toContain("+run.sh");
        expect(manualHistory.settings?.[0]?.diffSummary).toContain("~SKILL.md");

        // Enable auto-accept and publish v3 removing legacy.txt -> records Auto-accepted diff summary.
        yield* nodeB.sync.trustSkillOrigin({
          skillSlug: "diff-skill",
          originMemberId: statusA.memberId!,
          enabled: true,
        });
        const skillV3: SyncedSkillPayload = {
          slug: "diff-skill",
          contentHash: sha256Hex(UTF8_ENCODER.encode("v3")),
          manifest: [
            { path: "SKILL.md", sha256: h1v2, exec: false },
            { path: "run.sh", sha256: hSh, exec: true },
          ],
        };
        yield* nodeA.sync.publishLocalSkillChange({
          source: "watcher_scan",
          storeReadable: true,
          previousCount: 1,
          skills: [
            {
              slug: "diff-skill",
              payload: skillV3,
              blobs: new Map([
                [h1v2, f1v2],
                [hSh, addedSh],
              ]),
            },
          ],
          deletedSlugs: [],
        });
        yield* syncLedgerEntries(nodeA.ledger, nodeB.ledger);
        yield* nodeB.sync.reconcileNow();

        const autoHistory = yield* nodeB.sync.history({
          kind: "settings",
          ns: "skill-rollback",
          key: "diff-skill",
        });
        expect(
          autoHistory.settings?.some(
            (row) =>
              row.diffSummary?.includes("Auto-accepted: +0 added, ~0 modified, -1 removed") &&
              row.diffSummary?.includes("-legacy.txt"),
          ),
        ).toBe(true);

        // Stale direct transport ages out after 4 minutes when disconnected.
        const transportB = yield* nodeB.sync.getTransportContext();
        const connectedAtMs = yield* Clock.currentTimeMillis;
        transportB!.sessionOptions.sessionRegistry!.register({
          sessionId: "sess-a-1",
          memberId: statusA.memberId!,
          replicaId: statusA.replicaId!,
          connectedAtMs,
        });
        transportB!.sessionOptions.sessionRegistry!.unregister("sess-a-1");

        // Immediately after disconnect (recent sync): still reports "direct".
        const recentPeerA = (yield* nodeB.sync.members()).find(
          (m) => m.memberId === statusA.memberId,
        );
        expect(recentPeerA?.connected).toBe(false);
        expect(recentPeerA?.transport).toBe("direct");

        // After >4 minutes disconnected without relay: falls back to "offline".
        yield* TestClock.adjust("5 minutes");
        const stalePeerAOffline = (yield* nodeB.sync.members()).find(
          (m) => m.memberId === statusA.memberId,
        );
        expect(stalePeerAOffline?.transport).toBe("offline");

        // With relay configured while stale/disconnected: falls back to "relay".
        yield* nodeB.sync.configureRelay({
          config: { kind: "folder", enabled: true, localPath: "/tmp/stale-fallback-relay" },
        });
        const stalePeerARelay = (yield* nodeB.sync.members()).find(
          (m) => m.memberId === statusA.memberId,
        );
        expect(stalePeerARelay?.transport).toBe("relay");

        // removeMember uses single-tx removeMemberAtomic without calling separate reauthor/purge methods.
        yield* nodeB.sync.publishLocalSharedInstruction({ scope: "shared", text: "From B" });
        yield* syncLedgerEntries(nodeB.ledger, nodeA.ledger);
        yield* nodeA.sync.removeMember({
          memberId: statusB.memberId!,
          keepAdmitted: [],
          reason: "retired",
        });
        expect(removeMemberAtomicCalls).toBe(1);
        expect(separateReauthorCalls).toBe(0);
        expect(separatePurgeCalls).toBe(0);
      }),
  );

  it.effect(
    "backfills 485/485 notes in chunks, holds disk-edited secrets, authors 0 on rerun, and resumes cleanly after an interrupted chunk",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tmpDir = yield* fs.makeTempDirectoryScoped({ prefix: "profile-backfill-485-" });
        const store = yield* MemoryStore.make(path.join(tmpDir, "memory"));

        const repoKey = "github.com/acme/monolith";
        const repoMemScope = MemoryStore.repoScope(repoKey);
        yield* store.ensureScope({ scope: repoMemScope, label: "acme/monolith" });

        // Seed 10 global notes + 475 repo notes = 485 clean notes, plus 1 disk-edited secret note.
        const globalBatch = Array.from({ length: 10 }, (_, idx) => ({
          name: `global-note-${String(idx).padStart(3, "0")}`,
          type: "feedback" as const,
          title: `Global pref ${idx}`,
          description: `Preference number ${idx}`,
          writer: "user" as const,
          body: `Keep global rule ${idx} consistent across machines.`,
        }));
        yield* store.writeMany(MemoryStore.GLOBAL_SCOPE, globalBatch, "save");

        const repoBatch = Array.from({ length: 475 }, (_, idx) => ({
          name: `repo-note-${String(idx).padStart(3, "0")}`,
          type: "project" as const,
          title: `Repo fact ${idx}`,
          description: `Repository context ${idx}`,
          writer: "user" as const,
          body: `Repository detail number ${idx} for monolith.`,
        }));
        yield* store.writeMany(repoMemScope, repoBatch, "save");

        // Write a disk-edited note containing a secret directly under global scope.
        yield* fs.writeFileString(
          path.join(store.directory, "global", "leaked-aws.md"),
          `---\ntitle: Leaked key\ndescription: Disk edited secret\ntype: reference\nwriter: user\n---\nAKIAIOSFODNN7EXAMPLE\n`,
        );

        const persistenceCtx = yield* Layer.build(
          RepoBindings.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)),
        );
        const repoBindings = Context.get(persistenceCtx, RepoBindings.RepoBindingRepository);
        const projectId = ProjectId.make("proj-monolith");
        const projectRoot = path.join(tmpDir, "monolith");
        yield* fs.makeDirectory(projectRoot, { recursive: true });
        yield* repoBindings.bind({
          projectId,
          repoScopeKey: repoKey,
          boundVia: "grandfathered",
          remoteUrlAtBind: "https://github.com/acme/monolith.git",
        });

        const ledger = yield* openProfileLedger(":memory:");
        const crypto = yield* makeMemoryCrypto();
        const policy = yield* ManagedPolicy.fromDocument("/test/managed-policy.json", undefined);

        const sync = yield* makeWithOptions({
          environmentId: EnvironmentId.make("env-485"),
          label: "Studio",
          platform: { os: "darwin", arch: "arm64" },
          backfillChunkSize: 50,
          listProjects: () =>
            Effect.succeed([
              {
                projectId,
                title: "Monolith",
                workspaceRoot: projectRoot,
                createdAt: "2026-01-01T00:00:00.000Z",
              },
            ]),
          readRepositoryIdentity: () =>
            Effect.succeed({
              canonicalKey: repoKey,
              locator: {
                source: "git-remote",
                remoteName: "origin",
                remoteUrl: "https://github.com/acme/monolith.git",
              },
            } as unknown as RepositoryIdentity),
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.succeed(ProfileLedger, ledger),
              Layer.succeed(ProfileCrypto, crypto),
              Layer.succeed(ManagedPolicy.ManagedPolicy, policy),
              Layer.succeed(MemoryStore.MemoryStore, store),
              Layer.succeed(RepoBindings.RepoBindingRepository, repoBindings),
            ),
          ),
        );

        const created = yield* sync.createProfile({ profileName: "Big Fleet" });
        const memoryEntries = (yield* ledger.listEntries("memory")).filter((e) => e.deleted === 0);
        expect(memoryEntries).toHaveLength(485);
        expect(yield* ledger.getEntry("memory", "global/leaked-aws")).toBeNull();
        expect(created.coverage?.notes).toEqual({ local: 0, synced: 485, held: 1 });
        expect(created.coverage?.repos).toEqual({ bound: 1, unbound: 0, remoteChanged: 0 });

        // Cursors were written for both global and repo scopes; rerun authors 0 entries.
        const globalCursor = yield* ledger.getCursor(
          backfillCursorKey("memory", created.profileId!, MemoryStore.GLOBAL_SCOPE),
        );
        const repoCursor = yield* ledger.getCursor(
          backfillCursorKey("memory", created.profileId!, repoMemScope),
        );
        expect(globalCursor).toBeGreaterThan(0);
        expect(repoCursor).toBeGreaterThan(0);

        const rerunSkipped = yield* sync.backfillNow();
        expect(rerunSkipped.memory.every((r) => r.skippedCompleted && r.authored === 0)).toBe(true);

        const rerunForced = yield* sync.backfillNow({ force: true });
        const totalForcedAuthored = rerunForced.memory.reduce((acc, r) => acc + r.authored, 0);
        const totalForcedPresent = rerunForced.memory.reduce((acc, r) => acc + r.present, 0);
        const totalForcedHeld = rerunForced.memory.reduce((acc, r) => acc + r.held, 0);
        expect(totalForcedAuthored).toBe(0);
        expect(totalForcedPresent).toBe(485);
        expect(totalForcedHeld).toBe(1);

        // Interrupted chunk resume: fail on the 2nd memory chunk once, verify cursor stays 0, then resume.
        const tmpInterrupt = yield* fs.makeTempDirectoryScoped({ prefix: "profile-backfill-int-" });
        const interruptStore = yield* MemoryStore.make(path.join(tmpInterrupt, "memory"));
        yield* interruptStore.writeMany(
          MemoryStore.GLOBAL_SCOPE,
          Array.from({ length: 25 }, (_, i) => ({
            name: `int-note-${String(i).padStart(2, "0")}`,
            type: "feedback" as const,
            title: `Interrupt note ${i}`,
            description: `Interrupt test ${i}`,
            writer: "user" as const,
            body: `Chunk body ${i}`,
          })),
          "save",
        );

        const rawInterruptLedger = yield* openProfileLedger(":memory:");
        let memoryChunkCalls = 0;
        let failOnce = true;
        const flakyLedger: ProfileLedger["Service"] = {
          ...rawInterruptLedger,
          authorBatch: (input) => {
            if (input.items.some((item) => item.ns === "memory")) {
              memoryChunkCalls += 1;
              if (memoryChunkCalls === 2 && failOnce) {
                failOnce = false;
                return Effect.fail(
                  new ProfileLedgerError({ operation: "authorBatch", detail: "simulated crash" }),
                );
              }
            }
            return rawInterruptLedger.authorBatch(input);
          },
        };
        const interruptCrypto = yield* makeMemoryCrypto();
        const interruptSync = yield* makeWithOptions({
          environmentId: EnvironmentId.make("env-int"),
          label: "Interrupt Box",
          platform: { os: "darwin", arch: "arm64" },
          backfillChunkSize: 10,
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.succeed(ProfileLedger, flakyLedger),
              Layer.succeed(ProfileCrypto, interruptCrypto),
              Layer.succeed(ManagedPolicy.ManagedPolicy, policy),
              Layer.succeed(MemoryStore.MemoryStore, interruptStore),
            ),
          ),
        );

        const intStatus = yield* interruptSync.createProfile({ profileName: "Interrupt Fleet" });
        // Chunk 1 (10 notes) landed, chunk 2 failed -> cursor NOT persisted yet!
        expect(yield* rawInterruptLedger.listEntries("memory")).toHaveLength(10);
        expect(
          yield* rawInterruptLedger.getCursor(
            backfillCursorKey("memory", intStatus.profileId!, MemoryStore.GLOBAL_SCOPE),
          ),
        ).toBe(0);

        // Resuming finishes ONLY the remaining 15 notes and writes the completion cursor.
        const resumed = yield* interruptSync.backfillNow({ chunkSize: 10 });
        expect(resumed.memory[0]?.authored).toBe(15);
        expect(resumed.memory[0]?.present).toBe(10);
        expect(yield* rawInterruptLedger.listEntries("memory")).toHaveLength(25);
        expect(
          yield* rawInterruptLedger.getCursor(
            backfillCursorKey("memory", intStatus.profileId!, MemoryStore.GLOBAL_SCOPE),
          ),
        ).toBeGreaterThan(0);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "respects tombstones and peer-wins clashes with revision preservation, moves uniform project instructions on bind, projects late-bound repo settings, and detects remote_changed & unusable S3 relay",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tmpDir = yield* fs.makeTempDirectoryScoped({ prefix: "profile-backfill-clash-" });

        const repoKey = "github.com/acme/shared-app";
        const repoMemScope = MemoryStore.repoScope(repoKey);
        const divergentRepoKey = "github.com/acme/divergent";

        // Node A (peer with existing repo note, tombstone, repo-settings, and unwired repo-exec).
        const nodeA = yield* makeNode({
          environmentId: "env-peer-a",
          label: "Peer A",
          options: {
            s3ValidationOptions: {
              dnsLookup: () => Promise.resolve([{ address: "93.184.216.34", family: 4 }]),
            },
          },
        });
        const statusA = yield* nodeA.sync.createProfile({ profileName: "Clash Fleet" });
        const wallA = yield* Clock.currentTimeMillis;
        const keysA = Option.getOrThrow(yield* nodeA.crypto.loadMemberKeys());
        yield* nodeA.ledger.authorBatch({
          items: [
            {
              ns: "memory",
              key: `${repoMemScope}/clash-note`,
              value: encodeEntryJsonPayload({
                scope: repoMemScope,
                scopeLabel: "acme/shared-app",
                name: "clash-note",
                note: {
                  name: "clash-note",
                  type: "feedback",
                  title: "Peer Title",
                  description: "Peer desc",
                  writer: "user",
                  body: "Peer wins text",
                },
              }),
            },
            {
              ns: "memory",
              key: `${repoMemScope}/tombstoned-note`,
              value: null,
              deleted: 1,
            },
            {
              ns: "repo-settings",
              key: repoKey,
              value: encodeEntryJsonPayload({
                overrides: { defaultAutoPull: true },
              } satisfies SyncedRepoSettingsPayload),
            },
            {
              ns: "repo-exec",
              key: `${repoKey}/defaultProjectScripts`,
              value: encodeEntryJsonPayload([{ id: "build", name: "Build", command: "vp build" }]),
            },
          ],
          wallNowMs: wallA,
          signPrivDer: keysA.signPrivDer,
        });

        // Node B has local notes under repo:local:<root> and uniform project instructions.
        const storeB = yield* MemoryStore.make(path.join(tmpDir, "memory-b"));
        const projectRootB = path.join(tmpDir, "shared-app-b");
        const divRoot1 = path.join(tmpDir, "div-1");
        const divRoot2 = path.join(tmpDir, "div-2");
        yield* fs.makeDirectory(projectRootB, { recursive: true });
        yield* fs.makeDirectory(divRoot1, { recursive: true });
        yield* fs.makeDirectory(divRoot2, { recursive: true });
        const realRootB = yield* fs.realPath(projectRootB);
        const localScopeB = MemoryStore.repoScope(`local:${realRootB}`);

        yield* storeB.writeMany(
          localScopeB,
          [
            {
              name: "clash-note",
              type: "feedback",
              title: "Local Title",
              description: "Local desc",
              writer: "user",
              body: "Local loser text",
            },
            {
              name: "tombstoned-note",
              type: "project",
              title: "Should Stay Deleted",
              description: "Must not resurrect",
              writer: "user",
              body: "Deleted on peer",
            },
            {
              name: "only-on-b",
              type: "project",
              title: "B Local Note",
              description: "Absent on peer",
              writer: "user",
              body: "Backfill me cleanly",
            },
          ],
          "save",
        );

        const persistB = Layer.mergeAll(RepoBindings.layer, AgentInstructions.layer).pipe(
          Layer.provideMerge(SqlitePersistence.layerMemory),
        );
        const persistCtxB = yield* Layer.build(persistB);
        const repoBindingsB = Context.get(persistCtxB, RepoBindings.RepoBindingRepository);
        const agentInstrB = Context.get(persistCtxB, AgentInstructions.AgentInstructionsRepository);

        const p1 = ProjectId.make("proj-shared-b");
        const pDiv1 = ProjectId.make("proj-div-1");
        const pDiv2 = ProjectId.make("proj-div-2");
        yield* agentInstrB.set({
          key: AgentInstructions.projectScopeKey(p1),
          text: "Always use Effect.fn",
          updatedAt: "2026-12-09T00:00:00.000Z",
        });
        yield* agentInstrB.set({
          key: AgentInstructions.projectScopeKey(pDiv1),
          text: "Rule A",
          updatedAt: "2026-12-09T00:00:00.000Z",
        });
        yield* agentInstrB.set({
          key: AgentInstructions.projectScopeKey(pDiv2),
          text: "Rule B",
          updatedAt: "2026-12-09T00:00:00.000Z",
        });

        let currentRemoteForP1 = "https://github.com/acme/shared-app.git";
        let currentKeyForP1 = repoKey;
        const appliedRepoSettings: Array<{ readonly key: string; readonly autoPull: unknown }> = [];
        let settingsB: ServerSettings = DEFAULT_SERVER_SETTINGS;

        const ledgerB = yield* openProfileLedger(":memory:");
        const cryptoB = yield* makeMemoryCrypto();
        const policyB = yield* ManagedPolicy.fromDocument("/test/managed-policy.json", undefined);

        const syncB = yield* makeWithOptions({
          environmentId: EnvironmentId.make("env-peer-b"),
          label: "Peer B",
          platform: { os: "darwin", arch: "arm64" },
          listProjects: () =>
            Effect.succeed([
              {
                projectId: p1,
                title: "Shared App",
                workspaceRoot: projectRootB,
                createdAt: "2026-01-01T00:00:00.000Z",
              },
              {
                projectId: pDiv1,
                title: "Div 1",
                workspaceRoot: divRoot1,
                createdAt: "2026-01-01T00:00:00.000Z",
              },
              {
                projectId: pDiv2,
                title: "Div 2",
                workspaceRoot: divRoot2,
                createdAt: "2026-01-01T00:00:00.000Z",
              },
            ]),
          readRepositoryIdentity: (root) => {
            if (root === projectRootB) {
              return Effect.succeed({
                canonicalKey: currentKeyForP1,
                locator: {
                  source: "git-remote",
                  remoteName: "origin",
                  remoteUrl: currentRemoteForP1,
                },
              } as unknown as RepositoryIdentity);
            }
            return Effect.succeed(null);
          },
          hooks: {
            getServerSettings: () => Effect.succeed(settingsB),
            applyServerSettings: (next) =>
              Effect.sync(() => {
                settingsB = next;
              }),
            applyRepoSettings: Effect.fn("Test.applyRepoSettings")(
              function* (key: string, payload: SyncedRepoSettingsPayload) {
                const matched = yield* repoBindingsB.listByRepoScopeKey(key);
                if (matched.length === 0) return { matchedCount: 0 };
                appliedRepoSettings.push({ key, autoPull: payload.overrides.defaultAutoPull });
                return { matchedCount: matched.length };
              },
              Effect.mapError(
                (cause) =>
                  new ProfileSyncError({
                    reason: "storage_error",
                    detail: "Test applyRepoSettings failed.",
                    cause,
                  }),
              ),
            ),
          },
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.succeed(ProfileLedger, ledgerB),
              Layer.succeed(ProfileCrypto, cryptoB),
              Layer.succeed(ManagedPolicy.ManagedPolicy, policyB),
              Layer.succeed(MemoryStore.MemoryStore, storeB),
              Layer.succeed(RepoBindings.RepoBindingRepository, repoBindingsB),
              Layer.succeed(AgentInstructions.AgentInstructionsRepository, agentInstrB),
            ),
          ),
        );

        // Pre-unlink p1 temporarily? No — leave p1 unbound on join by making identity null during join.
        const savedKey = currentKeyForP1;
        currentKeyForP1 = "";
        const candidateB = yield* syncB.prepareJoin();
        const bundle = yield* nodeA.sync.admitMember({ candidate: candidateB });
        yield* syncB.completeJoin(bundle, { keepLocalOverrides: false });
        yield* syncLedgerEntries(nodeA.ledger, ledgerB);
        yield* syncB.reconcileNow({ force: true });

        // Before bind: repo-settings was NOT applied (0 matching bindings), and applied hash was NOT recorded.
        expect(appliedRepoSettings).toEqual([]);
        currentKeyForP1 = savedKey;

        // Bind p1 now: B2 late bind projects repo-settings, rekey keeps peer winner + revision, tombstone respected!
        const boundP1 = yield* syncB.bindRepoProject({
          projectId: p1,
          repoScopeKey: "spoofed/ignored-for-confirmed",
          boundVia: "confirmed",
          explicitJoinOrBind: true,
        });
        expect(boundP1.repoScopeKey).toBe(repoKey);
        expect(boundP1.remoteUrlAtBind).toBe("https://github.com/acme/shared-app.git");
        expect(appliedRepoSettings).toEqual([{ key: repoKey, autoPull: true }]);

        // Peer won `clash-note`, local loser kept in revision history.
        const liveClash = yield* storeB.read(repoMemScope, "clash-note");
        expect(liveClash?.body).toBe("Peer wins text");
        const clashRevs = yield* storeB.revisions(repoMemScope, "clash-note");
        expect(clashRevs.length).toBeGreaterThanOrEqual(1);
        const revNote = yield* storeB.readRevision(repoMemScope, "clash-note", clashRevs[0]!.id);
        expect(revNote?.body).toBe("Local loser text");

        // Tombstone respected: never resurrected locally or in ledger.
        expect(yield* storeB.read(repoMemScope, "tombstoned-note")).toBeUndefined();
        const tombEntry = yield* ledgerB.getEntry("memory", `${repoMemScope}/tombstoned-note`);
        expect(tombEntry?.deleted).toBe(1);

        // Local-only note backfilled cleanly.
        const backfilledB = yield* ledgerB.getEntry("memory", `${repoMemScope}/only-on-b`);
        expect(backfilledB?.deleted).toBe(0);

        // Uniform project instruction MOVED (not copied) to repo scope.
        const movedRepoInstr = yield* ledgerB.getEntry("instructions", `repo/${repoKey}`);
        expect(movedRepoInstr?.deleted).toBe(0);
        const remainingProjectInstr = yield* agentInstrB.get(AgentInstructions.projectScopeKey(p1));
        expect(Option.isNone(remainingProjectInstr)).toBe(true);

        // Divergent project instructions on another repo stay local (not moved).
        yield* repoBindingsB.bind({
          projectId: pDiv1,
          repoScopeKey: divergentRepoKey,
          boundVia: "manual",
        });
        yield* syncB.bindRepoProject({
          projectId: pDiv2,
          repoScopeKey: divergentRepoKey,
          boundVia: "manual",
          explicitJoinOrBind: true,
        });
        expect(yield* ledgerB.getEntry("instructions", `repo/${divergentRepoKey}`)).toBeNull();
        expect(
          Option.isSome(yield* agentInstrB.get(AgentInstructions.projectScopeKey(pDiv1))),
        ).toBe(true);
        expect(
          Option.isSome(yield* agentInstrB.get(AgentInstructions.projectScopeKey(pDiv2))),
        ).toBe(true);

        // Unwired repo-exec is counted as held in coverage.
        const statusAfterBind = yield* syncB.status();
        expect(statusAfterBind.coverage?.settings.held).toBeGreaterThanOrEqual(1);

        // https -> ssh set-url does NOT emit repo_remote_changed.
        currentRemoteForP1 = "git@github.com:acme/shared-app.git";
        yield* syncB.reconcileNow({ force: true });
        expect(
          (yield* syncB.attentionItems()).some((item) => item.kind === "repo_remote_changed"),
        ).toBe(false);

        // Genuine repository identity change emits repo_remote_changed while keeping sticky binding.
        currentKeyForP1 = "github.com/other/repo";
        currentRemoteForP1 = "https://github.com/other/repo.git";
        yield* syncB.reconcileNow({ force: true });
        const remoteChangedItem = (yield* syncB.attentionItems()).find(
          (item) => item.kind === "repo_remote_changed",
        );
        expect(remoteChangedItem).toBeDefined();
        expect(remoteChangedItem?.detail).toContain("github.com/other/repo");
        expect((yield* repoBindingsB.get(p1)).pipe(Option.map((b) => b.repoScopeKey))).toEqual(
          Option.some(repoKey),
        );

        // S3 relay configured on Node A without credentials/approval on Node B reports relayUsable: false.
        yield* nodeA.sync.configureRelay({
          config: {
            kind: "s3",
            enabled: true,
            endpoint: "https://s3.example.com",
            bucket: "onicode-relay",
            region: "auto",
            prefix: "",
            forcePathStyle: false,
          },
          credentials: { accessKeyId: "ak", secretAccessKey: "sk" },
        });
        yield* syncLedgerEntries(nodeA.ledger, ledgerB);
        const statusUnusableS3 = yield* syncB.status();
        expect(statusUnusableS3.relay?.kind).toBe("s3");
        expect(statusUnusableS3.relay?.enabled).toBe(true);
        expect(statusUnusableS3.relayUsable).toBe(false);
        expect(statusUnusableS3.relayUnusableReason).toBe("approval_required");

        // Keep unused statusA referenced cleanly.
        expect(statusA.profileId).toBe(statusAfterBind.profileId);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "P0-2: ProfileSyncService.layer provided with AgentInstructions.layer computes coverage.instructions.local and backfills shared instructions",
    () =>
      Effect.gen(function* () {
        const ledger = yield* openProfileLedger(":memory:");
        const crypto = yield* makeMemoryCrypto();
        const policy = yield* ManagedPolicy.fromDocument("/test/managed-policy.json", undefined);

        const persistLayer = Layer.mergeAll(
          AgentInstructions.layer,
          RepoBindings.layer,
          ProjectStore.layer,
        ).pipe(Layer.provideMerge(SqlitePersistence.layerMemory));
        const persistCtx = yield* Layer.build(persistLayer);
        const agentInstr = Context.get(persistCtx, AgentInstructions.AgentInstructionsRepository);
        const projectStore = Context.get(persistCtx, ProjectStore.ProjectStoreV2);

        const p1 = ProjectId.make("proj-instr-layer-1");
        yield* projectStore.apply({
          sequence: 1,
          type: "project.created",
          eventId: EventId.make("ev-p1"),
          aggregateKind: "project",
          aggregateId: p1,
          occurredAt: "2026-12-01T00:00:00.000Z",
          commandId: CommandId.make("cmd-p1"),
          causationEventId: null,
          correlationId: null,
          metadata: {},
          payload: {
            projectId: p1,
            title: "Instr Project",
            workspaceRoot: "/work/instr-project",
            defaultModelSelection: null,
            scripts: [],
            createdAt: "2026-12-01T00:00:00.000Z",
            updatedAt: "2026-12-01T00:00:00.000Z",
          },
        });
        yield* agentInstr.set({
          key: "environment",
          text: "Local machine rules",
          updatedAt: "2026-12-02T00:00:00.000Z",
        });
        yield* agentInstr.set({
          key: AgentInstructions.projectScopeKey(p1),
          text: "Local project rules",
          updatedAt: "2026-12-02T00:00:00.000Z",
        });
        yield* agentInstr.set({
          key: "shared",
          text: "Shared fleet instructions",
          updatedAt: "2026-12-02T00:00:00.000Z",
        });

        const serviceLayer = profileSyncLayer.pipe(
          Layer.provide(Layer.succeed(ProfileLedger, ledger)),
          Layer.provide(Layer.succeed(ProfileCrypto, crypto)),
          Layer.provide(Layer.succeed(ManagedPolicy.ManagedPolicy, policy)),
          Layer.provide(Layer.succeed(AgentInstructions.AgentInstructionsRepository, agentInstr)),
          Layer.provide(Layer.succeed(ProjectStore.ProjectStoreV2, projectStore)),
          Layer.provide(
            Layer.succeed(
              RepoBindings.RepoBindingRepository,
              Context.get(persistCtx, RepoBindings.RepoBindingRepository),
            ),
          ),
        );
        const sync = yield* ProfileSyncService.pipe(Effect.provide(serviceLayer));

        const created = yield* sync.createProfile({ profileName: "Instr Fleet" });
        // Environment (1) + Project (1) = 2 local instructions; Shared (1) backfilled into ledger.
        expect(created.coverage?.instructions.local).toBe(2);
        expect(created.coverage?.instructions.synced).toBe(1);
        const sharedEntry = yield* ledger.getEntry("instructions", "shared");
        expect(decodeEntryJsonPayload(sharedEntry?.value ?? null)).toEqual({
          text: "Shared fleet instructions",
        });
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "Neon P1-2: completeJoin defers backfill until after first reconcile and skips promoting local projectSettingsOverrides when keepLocalOverrides is false",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tmp = yield* fs.makeTempDirectoryScoped({ prefix: "profile-join-order-" });

        const repoKey = "github.com/acme/deferred-join";
        const projB = ProjectId.make("proj-join-b");
        const rootB = path.join(tmp, "repo-b");
        yield* fs.makeDirectory(rootB, { recursive: true });

        // Node A creates profile and admits Node B BEFORE authoring extra entries (simulating
        // peer entries/tombstones omitted from the 2 MiB join bundle).
        const nodeA = yield* makeNode({ environmentId: "env-join-a", label: "Founder A" });
        yield* nodeA.sync.createProfile({ profileName: "Deferred Backfill Fleet" });

        const storeB = yield* MemoryStore.make(path.join(tmp, "memory-b"));
        yield* storeB.writeMany(
          MemoryStore.GLOBAL_SCOPE,
          [
            {
              name: "omitted-peer-note",
              type: "feedback",
              title: "Local Stale",
              description: "Must not clobber peer",
              writer: "user",
              body: "Local copy on B",
            },
            {
              name: "omitted-tombstone",
              type: "project",
              title: "Deleted on Peer",
              description: "Must not resurrect",
              writer: "user",
              body: "Old note on B",
            },
          ],
          "save",
        );

        const persistCtxB = yield* Layer.build(
          RepoBindings.layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory)),
        );
        const repoBindingsB = Context.get(persistCtxB, RepoBindings.RepoBindingRepository);
        const ledgerB = yield* openProfileLedger(":memory:");
        const cryptoB = yield* makeMemoryCrypto();
        const policyB = yield* ManagedPolicy.fromDocument("/test/managed-policy.json", undefined);

        let settingsB: ServerSettings = {
          ...DEFAULT_SERVER_SETTINGS,
          projectSettingsOverrides: {
            [projB]: {
              defaultAutoPull: true,
              defaultProjectScripts: [
                {
                  id: "local-script",
                  name: "Local Script",
                  command: "echo local",
                  icon: "play",
                  runOnWorktreeCreate: false,
                },
              ],
            },
          },
        };

        const syncB = yield* makeWithOptions({
          environmentId: EnvironmentId.make("env-join-b"),
          label: "Joiner B",
          platform: { os: "darwin", arch: "arm64" },
          listProjects: () =>
            Effect.succeed([
              {
                projectId: projB,
                title: "Deferred Repo",
                workspaceRoot: rootB,
                createdAt: "2026-01-01T00:00:00.000Z",
              },
            ]),
          readRepositoryIdentity: () =>
            Effect.succeed({
              canonicalKey: repoKey,
              locator: {
                source: "git-remote",
                remoteName: "origin",
                remoteUrl: "https://github.com/acme/deferred-join.git",
              },
            } as unknown as RepositoryIdentity),
          hooks: {
            getServerSettings: () => Effect.succeed(settingsB),
            applyServerSettings: (next) =>
              Effect.sync(() => {
                settingsB = next;
              }),
          },
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.succeed(ProfileLedger, ledgerB),
              Layer.succeed(ProfileCrypto, cryptoB),
              Layer.succeed(ManagedPolicy.ManagedPolicy, policyB),
              Layer.succeed(MemoryStore.MemoryStore, storeB),
              Layer.succeed(RepoBindings.RepoBindingRepository, repoBindingsB),
            ),
          ),
        );

        const candB = yield* syncB.prepareJoin();
        const bundle = yield* nodeA.sync.admitMember({ candidate: candB });

        // Simulate entries omitted from the 2 MiB join bundle that exist on Node A.
        const wallA = yield* Clock.currentTimeMillis;
        const keysA = Option.getOrThrow(yield* nodeA.crypto.loadMemberKeys());
        yield* nodeA.ledger.authorBatch({
          items: [
            {
              ns: "memory",
              key: `${MemoryStore.GLOBAL_SCOPE}/omitted-peer-note`,
              value: encodeEntryJsonPayload({
                scope: MemoryStore.GLOBAL_SCOPE,
                name: "omitted-peer-note",
                note: {
                  name: "omitted-peer-note",
                  type: "feedback",
                  title: "Peer Canonical",
                  description: "Omitted from bundle",
                  writer: "user",
                  body: "Peer body wins after reconcile",
                },
              }),
            },
            {
              ns: "memory",
              key: `${MemoryStore.GLOBAL_SCOPE}/omitted-tombstone`,
              value: null,
              deleted: 1,
            },
          ],
          wallNowMs: wallA,
          signPrivDer: keysA.signPrivDer,
        });

        // Complete join with keepLocalOverrides: false -> backfill MUST be deferred until reconcile!
        yield* syncB.completeJoin(bundle, { keepLocalOverrides: false });
        expect(
          yield* ledgerB.getEntry("memory", `${MemoryStore.GLOBAL_SCOPE}/omitted-peer-note`),
        ).toBeNull();
        expect(
          yield* ledgerB.getEntry("memory", `${MemoryStore.GLOBAL_SCOPE}/omitted-tombstone`),
        ).toBeNull();
        expect(yield* ledgerB.getEntry("repo-settings", repoKey)).toBeNull();

        // First reconcile pulls Node A's omitted entries & tombstones FIRST, then runs deferred backfill.
        const transportA = yield* nodeA.sync.getTransportContext();
        const transportB = yield* syncB.getTransportContext();
        expect(transportA).not.toBeNull();
        expect(transportB).not.toBeNull();
        const [streamA, streamB] = createMemoryByteStreamPair();
        yield* Effect.all(
          [
            syncSession(
              streamA,
              "initiator",
              transportA!.ledger,
              transportA!.keys,
              transportA!.sessionOptions,
            ),
            syncSession(
              streamB,
              "responder",
              transportB!.ledger,
              transportB!.keys,
              transportB!.sessionOptions,
            ),
          ],
          { concurrency: "unbounded" },
        );
        yield* syncB.reconcileNow({ force: true });

        // Peer's omitted note won (not clobbered), local copy saved in revision history!
        const liveNote = yield* storeB.read(MemoryStore.GLOBAL_SCOPE, "omitted-peer-note");
        expect(liveNote?.body).toBe("Peer body wins after reconcile");
        const revs = yield* storeB.revisions(MemoryStore.GLOBAL_SCOPE, "omitted-peer-note");
        expect(revs.length).toBeGreaterThanOrEqual(1);
        const loserRev = yield* storeB.readRevision(
          MemoryStore.GLOBAL_SCOPE,
          "omitted-peer-note",
          revs[0]!.id,
        );
        expect(loserRev?.body).toBe("Local copy on B");

        // Peer's omitted tombstone was respected (never resurrected).
        const tombEntry = yield* ledgerB.getEntry(
          "memory",
          `${MemoryStore.GLOBAL_SCOPE}/omitted-tombstone`,
        );
        expect(tombEntry?.deleted).toBe(1);
        expect(yield* storeB.read(MemoryStore.GLOBAL_SCOPE, "omitted-tombstone")).toBeUndefined();

        // keepLocalOverrides: false skipped promoting local projectSettingsOverrides to repo-settings / repo-exec.
        expect(yield* ledgerB.getEntry("repo-settings", repoKey)).toBeNull();
        expect(yield* ledgerB.getEntry("repo-exec", `${repoKey}/defaultProjectScripts`)).toBeNull();
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "Neon P1-4, P2-1/P2-11, P2-5, P0-1d, P0-3: cheap profileIdentity(), single buildProjectionInputs in status(), manual key validation, SSH alias clone preference, coverage distribution metric, and project mutation binding hooks",
    () =>
      Effect.gen(function* () {
        let fullListEntriesCalls = 0;
        let listProjectsCalls = 0;
        const persistCtx = yield* Layer.build(
          RepoBindings.layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory)),
        );
        const repoBindings = Context.get(persistCtx, RepoBindings.RepoBindingRepository);

        const rawLedger = yield* openProfileLedger(":memory:");
        const spyLedger: ProfileLedger["Service"] = {
          ...rawLedger,
          listEntries: (ns) => {
            if (ns === undefined) fullListEntriesCalls += 1;
            return rawLedger.listEntries(ns);
          },
        };
        const crypto = yield* makeMemoryCrypto();
        const policy = yield* ManagedPolicy.fromDocument("/test/managed-policy.json", undefined);

        const pAlias = ProjectId.make("proj-ssh-alias");
        const pHook = ProjectId.make("proj-hook-lifecycle");
        const sync = yield* makeWithOptions({
          environmentId: EnvironmentId.make("env-cheap"),
          label: "Cheap Box",
          platform: { os: "darwin", arch: "arm64" },
          listProjects: () =>
            Effect.sync(() => {
              listProjectsCalls += 1;
              return [
                {
                  projectId: pAlias,
                  title: "Alias Repo",
                  workspaceRoot: "/work/alias",
                  createdAt: "2026-01-01T00:00:00.000Z",
                },
                {
                  projectId: pHook,
                  title: "Hook Repo",
                  workspaceRoot: "/work/hook-a",
                  createdAt: "2026-01-01T00:00:00.000Z",
                },
              ];
            }),
          readRepositoryIdentity: (root) => {
            if (root === "/work/alias") {
              return Effect.succeed({
                canonicalKey: "github.com/acme/alias-target",
                locator: {
                  source: "git-remote",
                  remoteName: "origin",
                  remoteUrl: "git@work-gh:acme/alias-target.git",
                },
              } as unknown as RepositoryIdentity);
            }
            if (root === "/work/hook-a") {
              return Effect.succeed({
                canonicalKey: "github.com/acme/hook-repo",
                locator: {
                  source: "git-remote",
                  remoteName: "origin",
                  remoteUrl: "https://github.com/acme/hook-repo.git",
                },
              } as unknown as RepositoryIdentity);
            }
            return Effect.succeed(null);
          },
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.succeed(ProfileLedger, spyLedger),
              Layer.succeed(ProfileCrypto, crypto),
              Layer.succeed(ManagedPolicy.ManagedPolicy, policy),
              Layer.succeed(RepoBindings.RepoBindingRepository, repoBindings),
            ),
          ),
        );

        // Before profile creation: profileIdentity returns nulls cheaply.
        expect(yield* sync.profileIdentity()).toEqual({ profileId: null, memberId: null });

        const created = yield* sync.createProfile({ profileName: "Fast Fleet" });

        // Reset spy counters after createProfile.
        fullListEntriesCalls = 0;
        listProjectsCalls = 0;

        // profileIdentity() does NOT run buildProjectionInputs or listProjects!
        const ident = yield* sync.profileIdentity();
        expect(ident).toEqual({ profileId: created.profileId, memberId: created.memberId });
        expect(fullListEntriesCalls).toBe(0);
        expect(listProjectsCalls).toBe(0);

        // status() calls buildProjectionInputs (full listEntries) ONLY ONCE (not 3 times)!
        yield* sync.status();
        expect(fullListEntriesCalls).toBe(1);

        // Neon P2-5: coverage metric is sampled as a distribution, not a monotonic counter.
        const sentDistributions: Array<{
          readonly name: string;
          readonly value: number;
          readonly unit: string;
          readonly attributes: Record<string, string>;
        }> = [];
        const sink: FeatureMetrics.SentryMetricsApi = {
          count: () => {},
          distribution: (name, value, { unit, attributes }) =>
            sentDistributions.push({ name, value, unit, attributes }),
        };
        yield* sync
          .backfillNow()
          .pipe(Effect.provideService(FeatureMetrics.FeatureMetricSink, sink));
        expect(
          sentDistributions.some(
            (m) =>
              m.name === "profile_sync.coverage" &&
              m.unit === "none" &&
              m.attributes.ns === "repos",
          ),
        ).toBe(true);

        // P0-1d: Onicode clone using an SSH host alias resolves canonical identity via readRepoIdentity.
        yield* repoBindings.remove(pAlias);
        const cloneDecision = yield* sync.evaluateProjectBinding({
          projectId: pAlias,
          workspaceRoot: "/work/alias",
          source: "clone",
          requestedCloneUrl: "git@work-gh:acme/alias-target.git",
        });
        expect(cloneDecision).toMatchObject({
          action: "bind",
          repoScopeKey: "github.com/acme/alias-target",
          via: "clone",
        });

        // Neon P2-1 & Opus P2-11: manual bind rejects ::subpath and local: keys cleanly.
        const subpathErr = yield* Effect.flip(
          sync.bindRepoProject({
            projectId: pAlias,
            repoScopeKey: "github.com/acme/mono::packages/app",
            boundVia: "manual",
          }),
        );
        expect(subpathErr.reason).toBe("invalid_input");

        const localErr = yield* Effect.flip(
          sync.bindRepoProject({
            projectId: pAlias,
            repoScopeKey: "local:/work/alias",
            boundVia: "manual",
          }),
        );
        expect(localErr.reason).toBe("invalid_input");

        // Manual bind with empty key canonicalizes via canonicalRepoKeyFromIdentity.
        const canonBound = yield* sync.bindRepoProject({
          projectId: pAlias,
          repoScopeKey: "",
          boundVia: "manual",
        });
        expect(canonBound.repoScopeKey).toBe("github.com/acme/alias-target");

        // P0-3: Shared project mutation hooks for create (agent_created), update (workspace_root_changed), and delete.
        yield* repoBindings.remove(pHook);
        const hookDeps = {
          profileSync: Option.some(sync),
          repoBindings: Option.some(repoBindings),
        };
        yield* applyProjectMutationBindingHook(
          {
            type: "created",
            projectId: pHook,
            workspaceRoot: "/work/hook-a",
            source: "agent_created",
          },
          hookDeps,
        );
        // Agent-created project emits repo_bind_prompt instead of auto-binding.
        expect(Option.isNone(yield* repoBindings.get(pHook))).toBe(true);
        expect(
          (yield* sync.attentionItems()).some(
            (item) => item.kind === "repo_bind_prompt" && item.key === pHook,
          ),
        ).toBe(true);

        // Bind project, then move workspaceRoot -> workspace_root_changed invalidates old binding.
        yield* sync.bindRepoProject({ projectId: pHook, boundVia: "confirmed" });
        expect(Option.isSome(yield* repoBindings.get(pHook))).toBe(true);
        yield* applyProjectMutationBindingHook(
          {
            type: "updated",
            projectId: pHook,
            previousWorkspaceRoot: "/work/hook-a",
            workspaceRoot: "/work/hook-no-remote",
          },
          hookDeps,
        );
        expect(Option.isNone(yield* repoBindings.get(pHook))).toBe(true);

        // Re-bind & add prompt attention, then delete -> removes BOTH repo_bindings row and repo attention.
        yield* sync.bindRepoProject({
          projectId: pHook,
          repoScopeKey: "github.com/acme/hook-repo",
          boundVia: "manual",
        });
        yield* applyProjectMutationBindingHook(
          {
            type: "created",
            projectId: pHook,
            workspaceRoot: "/work/hook-a",
            source: "agent_created",
          },
          hookDeps,
        );
        expect(Option.isSome(yield* repoBindings.get(pHook))).toBe(true);
        expect((yield* sync.attentionItems()).some((item) => item.key === pHook)).toBe(true);

        yield* applyProjectMutationBindingHook({ type: "deleted", projectId: pHook }, hookDeps);
        expect(Option.isNone(yield* repoBindings.get(pHook))).toBe(true);
        expect((yield* sync.attentionItems()).some((item) => item.key === pHook)).toBe(false);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "Opus R2 P1-1 + CR M7DVMK3: projectSettingsOverrideKeys edits and tombstones survive repeated reconciles without applied-hash wipes",
    () =>
      Effect.gen(function* () {
        const persistCtx = yield* Layer.build(
          RepoBindings.layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory)),
        );
        const repoBindings = Context.get(persistCtx, RepoBindings.RepoBindingRepository);
        const ledger = yield* openProfileLedger(":memory:");
        const crypto = yield* makeMemoryCrypto();
        const policy = yield* ManagedPolicy.fromDocument("/test/managed-policy.json", undefined);

        const repoKey = "github.com/acme/override-persist";
        const p1 = ProjectId.make("proj-override-persist");
        let settings: ServerSettings = {
          ...DEFAULT_SERVER_SETTINGS,
          projectSettingsOverrides: {
            [p1]: { defaultAutoPull: true },
          },
        };
        let applyRepoSettingsCalls = 0;

        const sync = yield* makeWithOptions({
          environmentId: EnvironmentId.make("env-override-persist"),
          label: "Override Box",
          platform: { os: "darwin", arch: "arm64" },
          listProjects: () =>
            Effect.succeed([
              {
                projectId: p1,
                title: "Override Repo",
                workspaceRoot: "/work/override-persist",
                createdAt: "2026-01-01T00:00:00.000Z",
              },
            ]),
          readRepositoryIdentity: () =>
            Effect.succeed({
              canonicalKey: repoKey,
              locator: {
                source: "git-remote",
                remoteName: "origin",
                remoteUrl: "https://github.com/acme/override-persist.git",
              },
            } as unknown as RepositoryIdentity),
          hooks: {
            getServerSettings: () => Effect.succeed(settings),
            applyServerSettings: (next) =>
              Effect.sync(() => {
                settings = next;
              }),
            applyRepoSettings: (_key: string, payload: SyncedRepoSettingsPayload) =>
              Effect.sync(() => {
                applyRepoSettingsCalls += 1;
                if (Object.keys(payload.overrides).length === 0) {
                  const { [p1]: _removed, ...rest } = settings.projectSettingsOverrides;
                  settings = { ...settings, projectSettingsOverrides: rest };
                } else {
                  settings = {
                    ...settings,
                    projectSettingsOverrides: {
                      ...settings.projectSettingsOverrides,
                      [p1]: {
                        ...settings.projectSettingsOverrides[p1],
                        ...payload.overrides,
                      },
                    },
                  };
                }
                return { matchedCount: 1 };
              }),
          },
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

        yield* sync.createProfile({ profileName: "Override Fleet" });
        yield* sync.reconcileNow({ force: true });

        // Routine reconcile must leave the applied projection hash intact (never wiped by backfill).
        const hashesBeforeEdit = yield* ledger.listAppliedProjectionHashes();
        expect(hashesBeforeEdit.some((h) => h.ns === "repo-settings" && h.key === repoKey)).toBe(
          true,
        );

        // User edits project override via `projectSettingsOverrideKeys` (matching current WS clients).
        settings = {
          ...settings,
          projectSettingsOverrides: {
            [p1]: { defaultAutoPull: false },
          },
        };
        const editPub = yield* sync.publishLocalSettingsChange({
          userSettings: settings,
          explicitlyChangedKeys: new Set(["projectSettingsOverrideKeys"]),
        });
        expect(editPub.publishedCount).toBe(1);

        // Reconcile twice: the edit survives both reconciles and the second reconcile does not re-apply.
        yield* sync.reconcileNow({ force: true });
        const callsAfterFirst = applyRepoSettingsCalls;
        yield* sync.reconcileNow({ force: true });
        expect(applyRepoSettingsCalls).toBe(callsAfterFirst);
        expect(settings.projectSettingsOverrides[p1]?.defaultAutoPull).toBe(false);
        const updatedEntry = yield* ledger.getEntry("repo-settings", repoKey);
        expect(updatedEntry?.deleted).toBe(0);
        expect(decodeEntryJsonPayload(updatedEntry?.value ?? null)).toEqual({
          overrides: { defaultAutoPull: false },
        });

        // Clearing the last override on the bound project authors a tombstone and survives two reconciles.
        settings = {
          ...settings,
          projectSettingsOverrides: {},
        };
        const clearPub = yield* sync.publishLocalSettingsChange({
          userSettings: settings,
          explicitlyChangedKeys: new Set(["projectSettingsOverrideKeys"]),
        });
        expect(clearPub.publishedCount).toBe(1);
        const tombEntry = yield* ledger.getEntry("repo-settings", repoKey);
        expect(tombEntry?.deleted).toBe(1);

        yield* sync.reconcileNow({ force: true });
        yield* sync.reconcileNow({ force: true });
        expect(settings.projectSettingsOverrides[p1]).toBeUndefined();
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "Opus R2 P1-2 + CR M7DVMLF: OID proof targets origin.remoteUrl (never upstream) on fork repositories",
    () =>
      Effect.gen(function* () {
        const persistCtx = yield* Layer.build(
          RepoBindings.layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory)),
        );
        const repoBindings = Context.get(persistCtx, RepoBindings.RepoBindingRepository);
        const ledger = yield* openProfileLedger(":memory:");
        const crypto = yield* makeMemoryCrypto();
        const policy = yield* ManagedPolicy.fromDocument("/test/managed-policy.json", undefined);

        const pFork = ProjectId.make("proj-fork-oid");
        const pMissingOriginUrl = ProjectId.make("proj-fork-missing-url");
        const observedEvidenceInputs: Array<CollectRepoBindingEvidenceInput> = [];

        const sync = yield* makeWithOptions({
          environmentId: EnvironmentId.make("env-fork-oid"),
          label: "Fork Box",
          platform: { os: "darwin", arch: "arm64" },
          readRepositoryIdentity: (root) => {
            if (root === "/work/fork") {
              return Effect.succeed({
                canonicalKey: "github.com/public/oss-upstream",
                locator: {
                  source: "git-remote",
                  remoteName: "upstream",
                  remoteUrl: "https://github.com/public/oss-upstream.git",
                },
                origin: {
                  canonicalKey: "github.com/private/fork-origin",
                  remoteUrl: "https://github.com/private/fork-origin.git",
                },
              } as unknown as RepositoryIdentity);
            }
            if (root === "/work/fork-no-origin-url") {
              return Effect.succeed({
                canonicalKey: "github.com/public/oss-upstream",
                locator: {
                  source: "git-remote",
                  remoteName: "upstream",
                  remoteUrl: "https://github.com/public/oss-upstream.git",
                },
                origin: {
                  canonicalKey: "github.com/private/fork-origin",
                },
              } as unknown as RepositoryIdentity);
            }
            return Effect.succeed(null);
          },
          collectRepoBindingEvidence: (input) =>
            Effect.sync(() => {
              observedEvidenceInputs.push(input);
              return {
                hasRealGit: true,
                configSafe: true,
                isWorktree: false,
                reciprocalWorktreeParentRoot: null,
                boundParentRepoKey: null,
                oidProofStatus: "failed" as const,
              };
            }),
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

        yield* sync.createProfile({ profileName: "Fork Guard Fleet" });

        const forkDecision = yield* sync.evaluateProjectBinding({
          projectId: pFork,
          workspaceRoot: "/work/fork",
          source: "user_add_folder",
        });
        expect(forkDecision).toEqual({
          action: "prompt",
          repoScopeKey: "github.com/private/fork-origin",
          reason: "oid_proof_failed",
        });
        expect(observedEvidenceInputs[0]?.remoteUrl).toBe(
          "https://github.com/private/fork-origin.git",
        );

        // When origin.remoteUrl is absent, OID proof receives null (never falls back to upstream).
        yield* sync.evaluateProjectBinding({
          projectId: pMissingOriginUrl,
          workspaceRoot: "/work/fork-no-origin-url",
          source: "user_add_folder",
        });
        expect(observedEvidenceInputs[1]?.remoteUrl).toBeNull();
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "Opus R2 P1-4: pending_join_backfill stays pending across 0-attempt reconciles against an unrouted member until a real sync succeeds",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tmp = yield* fs.makeTempDirectoryScoped({ prefix: "profile-join-0-attempts-" });

        const nodeA = yield* makeNode({ environmentId: "env-p14-a", label: "Founder A" });
        yield* nodeA.sync.createProfile({ profileName: "Zero-Attempt Guard Fleet" });

        const storeB = yield* MemoryStore.make(path.join(tmp, "memory-b"));
        yield* storeB.write(
          MemoryStore.GLOBAL_SCOPE,
          {
            name: "local-only-b",
            type: "project",
            title: "Local B Note",
            description: "Wait for peer sync before backfill",
            writer: "user",
            body: "Must wait until real sync completes",
          },
          "save",
        );

        const ledgerB = yield* openProfileLedger(":memory:");
        const cryptoB = yield* makeMemoryCrypto();
        const policyB = yield* ManagedPolicy.fromDocument("/test/managed-policy.json", undefined);

        const syncB = yield* makeWithOptions({
          environmentId: EnvironmentId.make("env-p14-b"),
          label: "Joiner B",
          platform: { os: "darwin", arch: "arm64" },
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.succeed(ProfileLedger, ledgerB),
              Layer.succeed(ProfileCrypto, cryptoB),
              Layer.succeed(ManagedPolicy.ManagedPolicy, policyB),
              Layer.succeed(MemoryStore.MemoryStore, storeB),
            ),
          ),
        );

        const candB = yield* syncB.prepareJoin();
        const bundle = yield* nodeA.sync.admitMember({ candidate: candB });
        yield* syncB.completeJoin(bundle, { keepLocalOverrides: false });

        // Reconcile twice with 0 attempts (no offered route, no relay, no inbound sync):
        // Node A is an active member, so pending_join_backfill MUST remain pending.
        yield* syncB.reconcileNow({ force: true });
        yield* syncB.reconcileNow({ force: true });
        expect((yield* ledgerB.listLocalDecisions("pending_join_backfill")).length).toBe(1);
        expect(
          yield* ledgerB.getEntry("memory", `${MemoryStore.GLOBAL_SCOPE}/local-only-b`),
        ).toBeNull();

        // Complete a real inbound sync session from Node A -> next reconcile runs backfill and clears pending_join_backfill!
        const transportA = yield* nodeA.sync.getTransportContext();
        const transportB = yield* syncB.getTransportContext();
        const [streamA, streamB] = createMemoryByteStreamPair();
        yield* Effect.all(
          [
            syncSession(
              streamA,
              "initiator",
              transportA!.ledger,
              transportA!.keys,
              transportA!.sessionOptions,
            ),
            syncSession(
              streamB,
              "responder",
              transportB!.ledger,
              transportB!.keys,
              transportB!.sessionOptions,
            ),
          ],
          { concurrency: "unbounded" },
        );

        yield* syncB.reconcileNow({ force: true });
        expect(yield* ledgerB.listLocalDecisions("pending_join_backfill")).toEqual([]);
        const backfilled = yield* ledgerB.getEntry(
          "memory",
          `${MemoryStore.GLOBAL_SCOPE}/local-only-b`,
        );
        expect(backfilled?.deleted).toBe(0);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "CR M7DVMLB, M7DVMK_, M7DVMLD: policy denial skips repo backfill/projection, failed grandfather bind stays retryable, and workspace_root_changed delete failure propagates",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tmp = yield* fs.makeTempDirectoryScoped({ prefix: "profile-r2-p2-" });

        // 1. M7DVMLB: ManagedPolicy sync.enabled=false blocks repo projection & backfill on bind/evaluate.
        const ledgerPolicy = yield* openProfileLedger(":memory:");
        const cryptoPolicy = yield* makeMemoryCrypto();
        const allowedPolicy = yield* ManagedPolicy.fromDocument(
          "/test/managed-policy.json",
          undefined,
        );
        const deniedPolicy = yield* ManagedPolicy.fromDocument("/test/managed-policy.json", {
          schemaVersion: 1,
          organization: "NoSyncCorp",
          limits: { sync: { enabled: false } },
        });
        const persistPolicy = yield* Layer.build(
          Layer.mergeAll(RepoBindings.layer, AgentInstructions.layer).pipe(
            Layer.provideMerge(SqlitePersistence.layerMemory),
          ),
        );
        const repoBindingsPolicy = Context.get(persistPolicy, RepoBindings.RepoBindingRepository);
        const agentInstrPolicy = Context.get(
          persistPolicy,
          AgentInstructions.AgentInstructionsRepository,
        );
        const storePolicy = yield* MemoryStore.make(path.join(tmp, "memory-policy"));

        // Bootstrap an existing profile while policy is allowed, then restart service with policy denied.
        const bootstrapSync = yield* makeWithOptions({
          environmentId: EnvironmentId.make("env-policy-repo"),
          label: "Policy Box",
          platform: { os: "darwin", arch: "arm64" },
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.succeed(ProfileLedger, ledgerPolicy),
              Layer.succeed(ProfileCrypto, cryptoPolicy),
              Layer.succeed(ManagedPolicy.ManagedPolicy, allowedPolicy),
            ),
          ),
        );
        yield* bootstrapSync.createProfile({ profileName: "Policy Fleet" });
        const entriesBeforeDeny = (yield* ledgerPolicy.listEntries()).length;

        const pDeniedBind = ProjectId.make("proj-denied-bind");
        const pDeniedClone = ProjectId.make("proj-denied-clone");
        const rootDenied1 = path.join(tmp, "denied-1");
        const rootDenied2 = path.join(tmp, "denied-2");
        yield* fs.makeDirectory(rootDenied1, { recursive: true });
        yield* fs.makeDirectory(rootDenied2, { recursive: true });
        yield* agentInstrPolicy.set({
          key: AgentInstructions.projectScopeKey(pDeniedBind),
          text: "Do not sync when policy denied",
          updatedAt: "2026-12-10T00:00:00.000Z",
        });

        let deniedProjectionCalls = 0;
        const deniedSync = yield* makeWithOptions({
          environmentId: EnvironmentId.make("env-policy-repo"),
          label: "Policy Box",
          platform: { os: "darwin", arch: "arm64" },
          listProjects: () =>
            Effect.succeed([
              {
                projectId: pDeniedBind,
                title: "Denied Bind",
                workspaceRoot: rootDenied1,
                createdAt: "2026-01-01T00:00:00.000Z",
              },
              {
                projectId: pDeniedClone,
                title: "Denied Clone",
                workspaceRoot: rootDenied2,
                createdAt: "2026-01-01T00:00:00.000Z",
              },
            ]),
          readRepositoryIdentity: (root) =>
            Effect.succeed({
              canonicalKey:
                root === rootDenied1
                  ? "github.com/acme/denied-bind"
                  : "github.com/acme/denied-clone",
              locator: {
                source: "git-remote",
                remoteName: "origin",
                remoteUrl:
                  root === rootDenied1
                    ? "https://github.com/acme/denied-bind.git"
                    : "https://github.com/acme/denied-clone.git",
              },
            } as unknown as RepositoryIdentity),
          hooks: {
            getServerSettings: () =>
              Effect.succeed({
                ...DEFAULT_SERVER_SETTINGS,
                projectSettingsOverrides: {
                  [pDeniedBind]: { defaultAutoPull: true },
                  [pDeniedClone]: { defaultAutoPull: true },
                },
              }),
            applyRepoSettings: () =>
              Effect.sync(() => {
                deniedProjectionCalls += 1;
                return { matchedCount: 1 };
              }),
          },
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.succeed(ProfileLedger, ledgerPolicy),
              Layer.succeed(ProfileCrypto, cryptoPolicy),
              Layer.succeed(ManagedPolicy.ManagedPolicy, deniedPolicy),
              Layer.succeed(RepoBindings.RepoBindingRepository, repoBindingsPolicy),
              Layer.succeed(AgentInstructions.AgentInstructionsRepository, agentInstrPolicy),
              Layer.succeed(MemoryStore.MemoryStore, storePolicy),
            ),
          ),
        );

        yield* deniedSync.bindRepoProject({
          projectId: pDeniedBind,
          boundVia: "confirmed",
          explicitJoinOrBind: true,
        });
        yield* deniedSync.evaluateProjectBinding({
          projectId: pDeniedClone,
          workspaceRoot: rootDenied2,
          source: "clone",
          requestedCloneUrl: "https://github.com/acme/denied-clone.git",
        });
        expect(deniedProjectionCalls).toBe(0);
        expect((yield* ledgerPolicy.listEntries()).length).toBe(entriesBeforeDeny);
        expect(
          yield* ledgerPolicy.getEntry("repo-settings", "github.com/acme/denied-bind"),
        ).toBeNull();
        expect(
          yield* ledgerPolicy.getEntry("repo-settings", "github.com/acme/denied-clone"),
        ).toBeNull();
        expect(
          yield* ledgerPolicy.getEntry("instructions", "repo/github.com/acme/denied-bind"),
        ).toBeNull();

        // 2. M7DVMK_ + M7DVMLD: failed grandfather bind leaves cursor unset for retry, and
        // workspace_root_changed fails cleanly if deleting the stale binding fails.
        const persistRetry = yield* Layer.build(
          RepoBindings.layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory)),
        );
        const rawBindings = Context.get(persistRetry, RepoBindings.RepoBindingRepository);
        let failNextBind = true;
        let failRemove = false;
        const flakyBindings: RepoBindings.RepoBindingRepository["Service"] = {
          ...rawBindings,
          bind: (input) =>
            failNextBind
              ? Effect.suspend(() => {
                  failNextBind = false;
                  return Effect.fail(
                    new PersistenceSqlError({
                      operation: "repoBindings.bind",
                      detail: "transient sqlite busy",
                    }),
                  );
                })
              : rawBindings.bind(input),
          remove: (projectId) =>
            failRemove
              ? Effect.fail(
                  new PersistenceSqlError({
                    operation: "repoBindings.remove",
                    detail: "remove failed",
                  }),
                )
              : rawBindings.remove(projectId),
        };

        const ledgerRetry = yield* openProfileLedger(":memory:");
        const cryptoRetry = yield* makeMemoryCrypto();
        const storeRetry = yield* MemoryStore.make(path.join(tmp, "memory-retry"));
        const pRetry = ProjectId.make("proj-gf-retry");
        const retryRoot = path.join(tmp, "retry-root");
        yield* fs.makeDirectory(retryRoot, { recursive: true });
        const realRetryRoot = yield* fs.realPath(retryRoot);
        yield* storeRetry.updateConfig(() => ({
          roots: {
            [`local:${realRetryRoot}`]: {
              key: "github.com/acme/retry-repo",
              label: "acme/retry-repo",
            },
          },
        }));

        const retrySync = yield* makeWithOptions({
          environmentId: EnvironmentId.make("env-gf-retry"),
          label: "Retry Box",
          platform: { os: "darwin", arch: "arm64" },
          listProjects: () =>
            Effect.succeed([
              {
                projectId: pRetry,
                title: "Retry Repo",
                workspaceRoot: retryRoot,
                createdAt: "1969-12-31T00:00:00.000Z",
              },
            ]),
          readRepositoryIdentity: () =>
            Effect.succeed({
              canonicalKey: "github.com/acme/retry-repo",
              locator: {
                source: "git-remote",
                remoteName: "origin",
                remoteUrl: "https://github.com/acme/retry-repo.git",
              },
            } as unknown as RepositoryIdentity),
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.succeed(ProfileLedger, ledgerRetry),
              Layer.succeed(ProfileCrypto, cryptoRetry),
              Layer.succeed(ManagedPolicy.ManagedPolicy, allowedPolicy),
              Layer.succeed(RepoBindings.RepoBindingRepository, flakyBindings),
              Layer.succeed(MemoryStore.MemoryStore, storeRetry),
            ),
          ),
        );

        // createProfile runs grandfatherProjectsOnCreateOrJoin -> first bind fails -> cursor MUST stay 0!
        const createdRetry = yield* retrySync.createProfile({ profileName: "Retry Fleet" });
        const gfCursorKey = upgradeGrandfatherCursorKey(createdRetry.profileId!);
        expect(yield* ledgerRetry.getCursor(gfCursorKey)).toBe(0);
        expect(Option.isNone(yield* rawBindings.get(pRetry))).toBe(true);

        // Next reconcile retries upgrade grandfather pass -> bind succeeds and saves cursor!
        yield* retrySync.reconcileNow({ force: true });
        expect(yield* ledgerRetry.getCursor(gfCursorKey)).toBeGreaterThan(0);
        expect(Option.isSome(yield* rawBindings.get(pRetry))).toBe(true);

        // workspace_root_changed with failing remove fails cleanly instead of returning stay_local.
        failRemove = true;
        const removeErr = yield* Effect.flip(
          retrySync.evaluateProjectBinding({
            projectId: pRetry,
            workspaceRoot: path.join(tmp, "moved-root"),
            source: "workspace_root_changed",
          }),
        );
        expect(removeErr.reason).toBe("storage_error");
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "audit #9: ServerSettings mutation choke point syncs model favorites/prefs surgically without tombstoning un-projected fleet favorites, skips no-op migrations, and backfills model-prefs once",
    () =>
      Effect.gen(function* () {
        const ledger = yield* openProfileLedger(":memory:");
        const crypto = yield* makeMemoryCrypto();
        const allowedPolicy = yield* ManagedPolicy.fromDocument(
          "/test/managed-policy.json",
          undefined,
        );
        const claudeId = ProviderInstanceId.make("claudeAgent");
        const settingsLayer = ServerSettingsModule.layerTest({
          favorites: [
            { provider: claudeId, model: "model-a" },
            { provider: claudeId, model: "model-b" },
          ],
          providerModelPreferences: {
            [claudeId]: {
              hiddenModels: ["legacy-hidden"],
              modelOrder: ["model-a", "model-b"],
            },
          },
        });
        const settingsCtx = yield* Layer.build(settingsLayer);
        const settingsService = Context.get(
          settingsCtx,
          ServerSettingsModule.ServerSettingsService,
        );

        const sync = yield* makeWithOptions({
          environmentId: EnvironmentId.make("env-model-prefs"),
          label: "Mini",
          platform: { os: "darwin", arch: "arm64" },
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.succeed(ProfileLedger, ledger),
              Layer.succeed(ProfileCrypto, crypto),
              Layer.succeed(ManagedPolicy.ManagedPolicy, allowedPolicy),
              Layer.succeed(ServerSettingsModule.ServerSettingsService, settingsService),
            ),
          ),
        );

        expect(yield* sync.isActive).toBe(false);
        const created = yield* sync.createProfile({ profileName: "Model Prefs Fleet" });
        expect(yield* sync.isActive).toBe(true);
        const statusBefore = yield* sync.status();
        expect(statusBefore.feedSeq).toBeGreaterThanOrEqual(0);

        // Simulate a 3rd favorite already present in the fleet ledger that local settings do NOT have yet.
        const keys = Option.getOrThrow(yield* crypto.loadMemberKeys());
        const nowMs = yield* Clock.currentTimeMillis;
        yield* ledger.authorEntry({
          ns: "model-favorite",
          key: `${claudeId}/model-fleet-only`,
          value: encodeEntryJsonPayload({ provider: claudeId, model: "model-fleet-only" }),
          wallNowMs: nowMs,
          signPrivDer: keys.signPrivDer,
        });

        // Toggle a new favorite via synthetic patch op -> publishes ONLY model-c and MUST NOT tombstone model-fleet-only!
        yield* settingsService.updateSettings({
          setModelFavorites: [{ provider: claudeId, model: "model-c", favorite: true }],
        });
        const fleetEntry = yield* ledger.getEntry("model-favorite", `${claudeId}/model-fleet-only`);
        expect(fleetEntry?.deleted).toBe(0);
        const addedEntry = yield* ledger.getEntry("model-favorite", `${claudeId}/model-c`);
        expect(addedEntry?.deleted).toBe(0);

        // Remove model-b -> tombstones ONLY model-b while model-fleet-only remains intact!
        yield* settingsService.updateSettings({
          setModelFavorites: [{ provider: claudeId, model: "model-b", favorite: false }],
        });
        expect((yield* ledger.getEntry("model-favorite", `${claudeId}/model-b`))?.deleted).toBe(1);
        expect(
          (yield* ledger.getEntry("model-favorite", `${claudeId}/model-fleet-only`))?.deleted,
        ).toBe(0);

        // Synthetic hidden models & order ops publish to model-pref/<instanceId>.
        yield* settingsService.updateSettings({
          setModelsHidden: [
            { provider: claudeId, model: "legacy-hidden", hidden: false },
            { provider: claudeId, model: "model-hidden-1", hidden: true },
          ],
        });
        yield* settingsService.updateSettings({
          setProviderModelOrder: { provider: claudeId, modelOrder: ["model-c", "model-a"] },
        });
        const prefEntry = yield* ledger.getEntry("model-pref", claudeId);
        expect(prefEntry?.deleted).toBe(0);
        expect(decodeEntryJsonPayload(prefEntry!.value)).toEqual({
          hiddenModels: ["model-hidden-1"],
          modelOrder: ["model-c", "model-a"],
        });

        // No-op migrateModelPreferences must NOT advance feedSeq or author stale entries.
        const feedSeqBeforeNoop = (yield* sync.status()).feedSeq ?? 0;
        yield* settingsService.updateSettings({
          migrateModelPreferences: {
            favorites: [{ provider: claudeId, model: "stale-migrated" }],
            providerModelPreferences: {},
          },
        });
        expect((yield* sync.status()).feedSeq ?? 0).toBe(feedSeqBeforeNoop);
        expect(yield* ledger.getEntry("model-favorite", `${claudeId}/stale-migrated`)).toBeNull();

        // One-time model-prefs backfill runs on reconcile and records its cursor.
        yield* sync.reconcileNow({ force: true });
        const modelPrefsCursor = backfillCursorKey("model-prefs", created.profileId!, "v1");
        expect(yield* ledger.getCursor(modelPrefsCursor)).toBeGreaterThan(0);
        expect((yield* ledger.getEntry("model-favorite", `${claudeId}/model-a`))?.deleted).toBe(0);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "audit #11 & #12: publishLocalSharedInstruction tombstones on clear and applyRepoExec materializes approved repo-exec scripts",
    () =>
      Effect.gen(function* () {
        const ledger = yield* openProfileLedger(":memory:");
        const crypto = yield* makeMemoryCrypto();
        const allowedPolicy = yield* ManagedPolicy.fromDocument(
          "/test/managed-policy.json",
          undefined,
        );
        const persistLayer = Layer.mergeAll(RepoBindings.layer, ProjectStore.layer).pipe(
          Layer.provideMerge(SqlitePersistence.layerMemory),
        );
        const persistCtx = yield* Layer.build(persistLayer);
        const repoBindings = Context.get(persistCtx, RepoBindings.RepoBindingRepository);
        const settingsCtx = yield* Layer.build(ServerSettingsModule.layerTest());
        const settingsService = Context.get(
          settingsCtx,
          ServerSettingsModule.ServerSettingsService,
        );

        const projectId = ProjectId.make("proj-repo-exec-1");
        const repoScopeKey = "github.com/acme/repo-exec-app";
        yield* repoBindings.bind({
          projectId,
          repoScopeKey,
          boundVia: "manual",
          remoteUrlAtBind: "https://github.com/acme/repo-exec-app.git",
        });

        const sync = yield* makeWithOptions({
          environmentId: EnvironmentId.make("env-repo-exec"),
          label: "Exec Host",
          platform: { os: "darwin", arch: "arm64" },
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.succeed(ProfileLedger, ledger),
              Layer.succeed(ProfileCrypto, crypto),
              Layer.succeed(ManagedPolicy.ManagedPolicy, allowedPolicy),
              Layer.succeed(RepoBindings.RepoBindingRepository, repoBindings),
              Layer.succeed(ServerSettingsModule.ServerSettingsService, settingsService),
            ),
          ),
        );

        yield* sync.createProfile({ profileName: "Exec Fleet" });

        // Shared instruction publish -> clear writes a real tombstone (deleted: 1, value: null).
        const pub = yield* sync.publishLocalSharedInstruction({
          scope: "shared",
          text: "Always run tests.",
        });
        expect(pub.published).toBe(true);
        const clear = yield* sync.publishLocalSharedInstruction({
          scope: "shared",
          text: "   ",
        });
        expect(clear.published).toBe(true);
        const instrEntry = yield* ledger.getEntry("instructions", "shared");
        expect(instrEntry?.deleted).toBe(1);
        expect(instrEntry?.value).toBeNull();
        // Clearing again is a no-op.
        const clearAgain = yield* sync.publishLocalSharedInstruction({
          scope: "shared",
          text: "",
        });
        expect(clearAgain.published).toBe(false);

        // Approved repo-exec/defaultProjectScripts applies via composeDefaultHooks().applyRepoExec.
        const keys = Option.getOrThrow(yield* crypto.loadMemberKeys());
        const scriptsPayload = [
          {
            id: "dev",
            name: "Dev",
            command: "vp run dev",
            icon: "play" as const,
            runOnWorktreeCreate: false,
          },
        ];
        const execKey = `${repoScopeKey}/defaultProjectScripts`;
        const nowMs = yield* Clock.currentTimeMillis;
        yield* ledger.authorEntry({
          ns: "repo-exec",
          key: execKey,
          value: encodeEntryJsonPayload(scriptsPayload),
          wallNowMs: nowMs,
          signPrivDer: keys.signPrivDer,
        });
        yield* sync.reconcileNow({ force: true });
        const pending = yield* sync.pendingApprovals();
        const repoExecPending = pending.find((p) => p.ns === "repo-exec" && p.key === execKey);
        expect(repoExecPending).toBeDefined();

        yield* sync.approve({
          ns: "repo-exec",
          key: execKey,
          execHash: repoExecPending!.execHash,
        });
        const appliedSettings = yield* settingsService.getSettings;
        expect(appliedSettings.projectSettingsOverrides[projectId]?.defaultProjectScripts).toEqual(
          scriptsPayload,
        );
        // After approval + apply, repo-exec must NOT remain held in coverage.
        const statusAfter = yield* sync.status();
        expect(statusAfter.coverage?.settings.held).toBe(0);

        // Regression (Opus #1): a repo-exec tombstone for a key never applied on this machine must
        // NOT wipe purely local project scripts on another newly bound repo.
        const localOnlyProjectId = ProjectId.make("proj-repo-exec-local-only");
        const localOnlyRepoKey = "github.com/acme/local-only-scripts";
        yield* settingsService.updateProjectSettingsOverride(
          localOnlyProjectId,
          { defaultProjectScripts: scriptsPayload },
          { origin: "internal" },
        );
        yield* ledger.authorEntry({
          ns: "repo-exec",
          key: `${localOnlyRepoKey}/defaultProjectScripts`,
          value: null,
          deleted: 1,
          wallNowMs: (yield* Clock.currentTimeMillis) + 10,
          signPrivDer: keys.signPrivDer,
        });
        yield* repoBindings.bind({
          projectId: localOnlyProjectId,
          repoScopeKey: localOnlyRepoKey,
          boundVia: "manual",
          remoteUrlAtBind: "https://github.com/acme/local-only-scripts.git",
        });
        yield* sync.reconcileNow({ force: true });
        const afterTombstone = yield* settingsService.getSettings;
        expect(
          afterTombstone.projectSettingsOverrides[localOnlyProjectId]?.defaultProjectScripts,
        ).toEqual(scriptsPayload);

        // Regression (Neon #3): projecting a remote model-favorite preserves pre-existing local
        // favorites so converge-then-union backfill unions both instead of wiping local ones.
        yield* settingsService.updateSettings(
          { favorites: [{ provider: ProviderInstanceId.make("claudeAgent"), model: "local-fav" }] },
          { origin: "internal" },
        );
        yield* ledger.authorEntry({
          ns: "model-favorite",
          key: "antigravity/remote-fav",
          value: encodeEntryJsonPayload({ provider: "antigravity", model: "remote-fav" }),
          wallNowMs: (yield* Clock.currentTimeMillis) + 20,
          signPrivDer: keys.signPrivDer,
        });
        yield* sync.reconcileNow({ force: true });
        const afterFavProjection = yield* settingsService.getSettings;
        expect(afterFavProjection.favorites).toEqual(
          expect.arrayContaining([
            { provider: "claudeAgent", model: "local-fav" },
            { provider: "antigravity", model: "remote-fav" },
          ]),
        );

        // Regression (Opus #6): local-only settings writes do not publish to the fleet ledger.
        const feedBeforeLocalWrite = (yield* sync.status()).feedSeq;
        yield* settingsService.updateSettings({
          dismissedMcpSignIns: ["https://mcp.local.example"],
        });
        expect((yield* sync.status()).feedSeq).toBe(feedBeforeLocalWrite);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "replays transiently failed live settings publish before first-reconcile projection without losing the edit",
    () =>
      Effect.gen(function* () {
        const ledger = yield* openProfileLedger(":memory:");
        const crypto = yield* makeMemoryCrypto();
        const allowedPolicy = yield* ManagedPolicy.fromDocument(
          "/test/managed-policy.json",
          undefined,
        );
        const settingsCtx = yield* Layer.build(ServerSettingsModule.layerTest());
        const settingsService = Context.get(
          settingsCtx,
          ServerSettingsModule.ServerSettingsService,
        );

        // Bootstrap a profile with an older ledger value for branchNamePrefix, then close its scope
        // so its mutation hook unregisters before the simulated restart.
        yield* Effect.scoped(
          Effect.gen(function* () {
            const initialSync = yield* makeWithOptions({
              environmentId: EnvironmentId.make("env-retry-pre-proj"),
              label: "Retry Host",
              platform: { os: "darwin", arch: "arm64" },
            }).pipe(
              Effect.provide(
                Layer.mergeAll(
                  Layer.succeed(ProfileLedger, ledger),
                  Layer.succeed(ProfileCrypto, crypto),
                  Layer.succeed(ManagedPolicy.ManagedPolicy, allowedPolicy),
                  Layer.succeed(ServerSettingsModule.ServerSettingsService, settingsService),
                ),
              ),
            );
            yield* initialSync.createProfile({ profileName: "Retry Fleet" });
            yield* settingsService.updateSettings({ branchNamePrefix: "old-prefix" });
          }),
        );
        const initialEntry = yield* ledger.getEntry("settings", "branchNamePrefix");
        expect(decodeEntryJsonPayload(initialEntry!.value)).toBe("old-prefix");

        // Restart service (firstReconcileRef = false, hasProjectedOnceRef = false) with a ledger
        // whose first live authorBatch fails transiently.
        let failOnce = true;
        const flakyLedger: typeof ledger = {
          ...ledger,
          authorBatch: (input) => {
            if (
              failOnce &&
              input.items.some((item) => item.ns === "settings" && item.key === "branchNamePrefix")
            ) {
              failOnce = false;
              return Effect.fail(
                new ProfileLedgerError({ operation: "authorBatch", detail: "SQLITE_BUSY" }),
              );
            }
            return ledger.authorBatch(input);
          },
        };

        const restartedSync = yield* makeWithOptions({
          environmentId: EnvironmentId.make("env-retry-pre-proj"),
          label: "Retry Host",
          platform: { os: "darwin", arch: "arm64" },
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.succeed(ProfileLedger, flakyLedger),
              Layer.succeed(ProfileCrypto, crypto),
              Layer.succeed(ManagedPolicy.ManagedPolicy, allowedPolicy),
              Layer.succeed(ServerSettingsModule.ServerSettingsService, settingsService),
            ),
          ),
        );

        // Live edit commits locally before first reconcile, while publication transiently fails.
        yield* settingsService.updateSettings({ branchNamePrefix: "new-prefix" });
        expect(failOnce).toBe(false);
        expect((yield* settingsService.getSettings).branchNamePrefix).toBe("new-prefix");
        expect(
          decodeEntryJsonPayload((yield* ledger.getEntry("settings", "branchNamePrefix"))!.value),
        ).toBe("old-prefix");

        // First reconcile replays the failed live publish BEFORE projection so "old-prefix"
        // cannot overwrite local "new-prefix" and discard the queued retry.
        yield* restartedSync.reconcileNow({ force: true });
        expect((yield* settingsService.getSettings).branchNamePrefix).toBe("new-prefix");
        expect(
          decodeEntryJsonPayload((yield* ledger.getEntry("settings", "branchNamePrefix"))!.value),
        ).toBe("new-prefix");

        // Superseding local write after a transient failure must not be overwritten by replay.
        failOnce = true;
        yield* settingsService.updateSettings({ branchNamePrefix: "failed-middle" });
        yield* settingsService.updateSettings({ branchNamePrefix: "final-winner" });
        yield* restartedSync.reconcileNow({ force: true });
        expect((yield* settingsService.getSettings).branchNamePrefix).toBe("final-winner");
        expect(
          decodeEntryJsonPayload((yield* ledger.getEntry("settings", "branchNamePrefix"))!.value),
        ).toBe("final-winner");
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "editing a local-only project override does not tombstone unprojected repo-settings or repo-exec in the same scope",
    () =>
      Effect.gen(function* () {
        const ledger = yield* openProfileLedger(":memory:");
        const crypto = yield* makeMemoryCrypto();
        const allowedPolicy = yield* ManagedPolicy.fromDocument(
          "/test/managed-policy.json",
          undefined,
        );
        const persistLayer = Layer.mergeAll(RepoBindings.layer, ProjectStore.layer).pipe(
          Layer.provideMerge(SqlitePersistence.layerMemory),
        );
        const persistCtx = yield* Layer.build(persistLayer);
        const repoBindings = Context.get(persistCtx, RepoBindings.RepoBindingRepository);
        const settingsCtx = yield* Layer.build(ServerSettingsModule.layerTest());
        const settingsService = Context.get(
          settingsCtx,
          ServerSettingsModule.ServerSettingsService,
        );

        const projectId = ProjectId.make("proj-local-edit-scope");
        const repoScopeKey = "github.com/acme/unprojected-repo";
        yield* repoBindings.bind({
          projectId,
          repoScopeKey,
          boundVia: "manual",
          remoteUrlAtBind: "https://github.com/acme/unprojected-repo.git",
        });

        const sync = yield* makeWithOptions({
          environmentId: EnvironmentId.make("env-local-edit-scope"),
          label: "Scope Host",
          platform: { os: "darwin", arch: "arm64" },
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.succeed(ProfileLedger, ledger),
              Layer.succeed(ProfileCrypto, crypto),
              Layer.succeed(ManagedPolicy.ManagedPolicy, allowedPolicy),
              Layer.succeed(RepoBindings.RepoBindingRepository, repoBindings),
              Layer.succeed(ServerSettingsModule.ServerSettingsService, settingsService),
            ),
          ),
        );
        yield* sync.createProfile({ profileName: "Scope Fleet" });

        // Seed unprojected repo-settings and repo-exec entries directly into the ledger.
        const keys = Option.getOrThrow(yield* crypto.loadMemberKeys());
        const nowMs = yield* Clock.currentTimeMillis;
        const execKey = `${repoScopeKey}/defaultProjectScripts`;
        yield* ledger.authorEntry({
          ns: "repo-settings",
          key: repoScopeKey,
          value: encodeEntryJsonPayload({ overrides: { defaultThreadEnvMode: "worktree" } }),
          wallNowMs: nowMs,
          signPrivDer: keys.signPrivDer,
        });
        yield* ledger.authorEntry({
          ns: "repo-exec",
          key: execKey,
          value: encodeEntryJsonPayload([
            {
              id: "test",
              name: "Test",
              command: "vp test",
              icon: "play" as const,
              runOnWorktreeCreate: false,
            },
          ]),
          wallNowMs: nowMs + 1,
          signPrivDer: keys.signPrivDer,
        });

        // Edit a local-only project override on the same bound project before projection runs.
        yield* settingsService.updateProjectSettingsOverride(projectId, {
          defaultRuntimeMode: "full-access",
        });

        // Neither unprojected repo-settings nor repo-exec may be tombstoned.
        expect((yield* ledger.getEntry("repo-settings", repoScopeKey))?.deleted).toBe(0);
        expect((yield* ledger.getEntry("repo-exec", execKey))?.deleted).toBe(0);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "clears omitted shared MCP switches on repo-settings projection while preserving local pins/transports, and authorBatchDetailed reports mutated=false on absentOnly collisions",
    () =>
      Effect.gen(function* () {
        const ledger = yield* openProfileLedger(":memory:");
        const crypto = yield* makeMemoryCrypto();
        const allowedPolicy = yield* ManagedPolicy.fromDocument(
          "/test/managed-policy.json",
          undefined,
        );
        const persistLayer = Layer.mergeAll(RepoBindings.layer, ProjectStore.layer).pipe(
          Layer.provideMerge(SqlitePersistence.layerMemory),
        );
        const persistCtx = yield* Layer.build(persistLayer);
        const repoBindings = Context.get(persistCtx, RepoBindings.RepoBindingRepository);
        const settingsCtx = yield* Layer.build(ServerSettingsModule.layerTest());
        const settingsService = Context.get(
          settingsCtx,
          ServerSettingsModule.ServerSettingsService,
        );

        const projectId = ProjectId.make("proj-mcp-switch-clear");
        const repoScopeKey = "github.com/acme/mcp-switch-repo";
        yield* repoBindings.bind({
          projectId,
          repoScopeKey,
          boundVia: "manual",
          remoteUrlAtBind: "https://github.com/acme/mcp-switch-repo.git",
        });

        const sync = yield* makeWithOptions({
          environmentId: EnvironmentId.make("env-mcp-switch-clear"),
          label: "Switch Host",
          platform: { os: "darwin", arch: "arm64" },
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.succeed(ProfileLedger, ledger),
              Layer.succeed(ProfileCrypto, crypto),
              Layer.succeed(ManagedPolicy.ManagedPolicy, allowedPolicy),
              Layer.succeed(RepoBindings.RepoBindingRepository, repoBindings),
              Layer.succeed(ServerSettingsModule.ServerSettingsService, settingsService),
            ),
          ),
        );
        yield* sync.createProfile({ profileName: "Switch Fleet" });

        // Seed local project overrides with: 1 shared switch, 1 .mcp.json pin, 1 local transport.
        yield* settingsService.updateProjectSettingsOverride(
          projectId,
          {
            mcpServers: {
              ["docs" as McpServerName]: { enabled: false },
              ["pinned" as McpServerName]: {
                enabled: true,
                repository: { name: "pinned", sha256: "abc123" },
              },
              ["local-exec" as McpServerName]: {
                enabled: true,
                transport: { type: "stdio", command: "node", args: ["srv.js"], env: [] },
              },
            },
          },
          { origin: "internal" },
        );

        // Project a repo-settings snapshot that omits the shared "docs" switch.
        const keys = Option.getOrThrow(yield* crypto.loadMemberKeys());
        const nowMs = yield* Clock.currentTimeMillis;
        yield* ledger.authorEntry({
          ns: "repo-settings",
          key: repoScopeKey,
          value: encodeEntryJsonPayload({ overrides: { defaultAutoPull: true } }),
          wallNowMs: nowMs + 10,
          signPrivDer: keys.signPrivDer,
        });
        yield* sync.reconcileNow({ force: true });

        const projectedMcp = (yield* settingsService.getSettings).projectSettingsOverrides[
          projectId
        ]?.mcpServers;
        expect(projectedMcp?.["docs" as McpServerName]).toBeUndefined();
        expect(projectedMcp?.["pinned" as McpServerName]?.repository).toEqual({
          name: "pinned",
          sha256: "abc123",
        });
        expect(projectedMcp?.["local-exec" as McpServerName]?.transport).toBeDefined();

        // authorBatchDetailed returns exact transactional mutated=false on absentOnly collision.
        const steps = yield* ledger.authorBatchDetailed({
          items: [
            {
              ns: "repo-settings",
              key: repoScopeKey,
              value: encodeEntryJsonPayload({ overrides: { defaultAutoPull: false } }),
              absentOnly: true,
            },
            {
              ns: "settings",
              key: "branchNamePrefix",
              value: encodeEntryJsonPayload("fresh-prefix"),
              absentOnly: true,
            },
          ],
          wallNowMs: nowMs + 20,
          signPrivDer: keys.signPrivDer,
        });
        expect(steps[0]?.mutated).toBe(false);
        expect(steps[1]?.mutated).toBe(true);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "backfills pre-existing local skills, themes, keybindings, and schedules absent-only without clobbering existing entries",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "onicode-sync-backfill-" });

        // Seed real local skill (with two byte-identical files to verify deduped blobHash approval),
        // custom theme + CSS, and user keybinding delta on disk.
        const helperSkillDir = path.join(baseDir, "userdata", "skills", "helper");
        yield* fs.makeDirectory(path.join(helperSkillDir, "a"), { recursive: true });
        yield* fs.makeDirectory(path.join(helperSkillDir, "b"), { recursive: true });
        yield* fs.writeFileString(
          path.join(helperSkillDir, "SKILL.md"),
          "---\nname: helper\ndescription: Helper skill\n---\nHelp.\n",
        );
        yield* fs.writeFileString(path.join(helperSkillDir, "a", "__init__.py"), "");
        yield* fs.writeFileString(path.join(helperSkillDir, "b", "__init__.py"), "");

        const themesDir = path.join(baseDir, "userdata", "themes");
        yield* fs.makeDirectory(themesDir, { recursive: true });
        yield* fs.writeFileString(
          path.join(themesDir, "sunset-custom.json"),
          JSON.stringify({
            version: 1,
            name: "Sunset Custom",
            appearance: "dark",
            canvas: "#1a1b26",
            accent: "#ff6600",
            css: ":root { --accent: #ff6600; }",
          }),
        );

        yield* fs.writeFileString(
          path.join(baseDir, "userdata", "keybindings.json"),
          JSON.stringify([{ key: "mod+shift+9", command: "chat.new" }]),
        );

        const ledger = yield* openProfileLedger(":memory:");
        const crypto = yield* makeMemoryCrypto();
        const allowedPolicy = yield* ManagedPolicy.fromDocument(
          "/test/managed-policy.json",
          undefined,
        );
        const taskId = ScheduledTaskId.make("sched-local-1");
        const unused = () => Effect.die("unused in backfill test");
        const scheduleService = ScheduledTaskService.ScheduledTaskService.of({
          list: unused,
          find: unused,
          findSettled: unused,
          subscribeList: () => {
            throw new Error("unused");
          },
          upsert: unused,
          setEnabled: unused,
          delete: unused,
          deleteForThread: unused,
          moveThreadTasks: unused,
          runNow: unused,
          rotateWebhookToken: unused,
          listWebhookDeliveries: unused,
          getWebhookDelivery: unused,
          triggerWebhook: unused,
          exportOwnedScheduleReplicas: (input) =>
            Effect.succeed([
              {
                taskId,
                ownerMemberId: input.ownerMemberId,
                ...(input.ownerLabel !== undefined ? { ownerLabel: input.ownerLabel } : {}),
                title: "Daily Digest",
                prompt: "Summarize daily changes.",
                enabled: true,
                schedule: { type: "fixed_time" as const, timeOfDay: "09:00" },
                timeZone: "UTC",
                threadMode: "fresh_session" as const,
                hasBoundThread: false,
                nextRunAt: null,
                lastRunAt: null,
                lastRunStatus: "never" as const,
                updatedAt: "2026-12-15T00:00:00.000Z",
              },
            ]),
        });

        const configLayer = Layer.fresh(ServerConfig.layerTest(baseDir, baseDir));
        const settingsLayer = ServerSettingsModule.layerTest(DEFAULT_SERVER_SETTINGS);
        const resourceLayers = Layer.mergeAll(
          SkillStore.layer.pipe(Layer.provide(SkillFetcher.layer), Layer.provide(configLayer)),
          EnvironmentTheme.layer.pipe(Layer.provide(configLayer), Layer.provide(settingsLayer)),
          Keybindings.layer.pipe(Layer.provide(configLayer)),
          Layer.succeed(ScheduledTaskService.ScheduledTaskService, scheduleService),
        );

        const sentMetrics: Array<{
          readonly name: string;
          readonly attributes: Record<string, unknown>;
        }> = [];
        const sync = yield* makeWithOptions({
          environmentId: EnvironmentId.make("env-resource-backfill"),
          label: "Founder Mac",
          platform: { os: "darwin", arch: "arm64" },
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.succeed(ProfileLedger, ledger),
              Layer.succeed(ProfileCrypto, crypto),
              Layer.succeed(ManagedPolicy.ManagedPolicy, allowedPolicy),
              resourceLayers,
            ),
          ),
        );

        const created = yield* sync.createProfile({ profileName: "Full Backfill" }).pipe(
          Effect.provideService(FeatureMetrics.FeatureMetricSink, {
            count: (name, _value, opts) => {
              sentMetrics.push({ name, attributes: { ...opts.attributes } });
            },
            distribution: () => {},
          }),
        );
        const memberId = created.memberId!;

        // All four namespaces were backfilled absent-only and self-approved where Class B,
        // including deduplicated execHash matching for skills with identical files.
        const skillEntry = yield* ledger.getEntry("skill", "helper");
        expect(skillEntry?.deleted).toBe(0);
        expect(yield* ledger.getApproval("skill", "helper")).not.toBeNull();
        expect(yield* sync.pendingApprovals()).toEqual([]);

        const themeEntry = yield* ledger.getEntry("theme", "sunset-custom");
        const themeCssEntry = yield* ledger.getEntry("theme-css", "sunset-custom");
        expect(themeEntry?.deleted).toBe(0);
        expect(themeCssEntry?.deleted).toBe(0);
        expect(yield* ledger.getApproval("theme-css", "sunset-custom")).not.toBeNull();

        const keybindingEntries = yield* ledger.listEntries("keybinding");
        expect(keybindingEntries).toHaveLength(1);
        expect(keybindingEntries[0]?.key).toMatch(/^(?:mac|other)\//);

        const scheduleEntry = yield* ledger.getEntry("schedule", `${memberId}/${taskId}`);
        expect(scheduleEntry?.deleted).toBe(0);

        const backfillNamespaces = sentMetrics
          .filter((m) => m.name === "profile_sync.backfill")
          .map((m) => m.attributes.ns);
        expect(backfillNamespaces).toEqual(
          expect.arrayContaining(["skill", "theme", "shortcuts", "schedule"]),
        );

        // Re-running backfill after cursors are recorded authors zero duplicate entries.
        const seqBefore = (yield* ledger.getProfile())?.nextFeedSeq;
        yield* sync.backfillNow();
        expect((yield* ledger.getProfile())?.nextFeedSeq).toBe(seqBefore);

        // A tombstoned theme in the ledger must not be resurrected or receive orphaned theme-css
        // even when backfill is forced while the local theme file with CSS is still on disk.
        const keys = yield* crypto.ensureMemberKeys();
        const nowMs = yield* Clock.currentTimeMillis;
        yield* ledger.authorBatch({
          items: [{ ns: "theme", key: "tombstoned-theme", value: null, deleted: 1 }],
          wallNowMs: nowMs + 10_000,
          signPrivDer: keys.signPrivDer,
        });
        yield* fs.writeFileString(
          path.join(themesDir, "tombstoned-theme.json"),
          JSON.stringify({
            version: 1,
            name: "Tombstoned",
            appearance: "dark",
            canvas: "#101010",
            accent: "#00ff00",
            css: ":root { --accent: #00ff00; }",
          }),
        );
        yield* sync.backfillNow({ force: true });
        expect((yield* ledger.getEntry("theme", "tombstoned-theme"))?.deleted).toBe(1);
        expect(yield* ledger.getEntry("theme-css", "tombstoned-theme")).toBeNull();
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "withholds unapproved held provider-exec members from providerPools until approved and respects settings-exec overrides",
    () =>
      Effect.gen(function* () {
        const nodeA = yield* makeNode({
          environmentId: "env-pool-a",
          label: "Pool Author",
        });
        const nodeB = yield* makeNode({
          environmentId: "env-pool-b",
          label: "Pool Receiver",
        });

        const execId = ProviderInstanceId.make("claude-extra");
        const execId2 = ProviderInstanceId.make("claude-extra-2");
        const builtinId = ProviderInstanceId.make("claudeAgent");
        const poolId = ProviderPoolId.make("claude-team");
        const claudeDriver = ProviderDriverKind.make("claudeAgent");

        yield* nodeA.sync.createProfile({ profileName: "Pool Fleet" });
        const preparedB = yield* nodeB.sync.prepareJoin();
        const admitted = yield* nodeA.sync.admitMember({ candidate: preparedB });
        yield* nodeB.sync.completeJoin(admitted, { trustAdmitter: false });

        // Author two adjacent Class B provider-exec entries (tilde homePath), a Class A
        // providerPools referencing both, and a Class B settings-exec/defaultProjectScripts on Node A.
        const nextSettingsA: ServerSettings = {
          ...nodeA.getSettings(),
          providerInstances: {
            [execId]: {
              driver: claudeDriver,
              displayName: "Claude Extra",
              config: { homePath: "~/.claude-extra" },
            },
            [execId2]: {
              driver: claudeDriver,
              displayName: "Claude Extra 2",
              config: { homePath: "~/.claude-extra-2" },
            },
          } as ServerSettings["providerInstances"],
          providerPools: {
            [poolId]: {
              driver: claudeDriver,
              label: "Claude Team",
              mode: "priority_drain",
              autoFailover: true,
              members: [
                { instanceId: builtinId, role: "primary" },
                { instanceId: execId, role: "spillover" },
                { instanceId: execId2, role: "spillover" },
              ],
            },
          } as ServerSettings["providerPools"],
          defaultProjectScripts: [
            {
              id: "test",
              name: "Test",
              command: "vp test",
              icon: "play",
              runOnWorktreeCreate: false,
            },
          ],
        };
        nodeA.setSettings(nextSettingsA);
        yield* nodeA.sync.publishLocalSettingsChange({
          userSettings: nextSettingsA,
          explicitlyChangedKeys: new Set([
            "providerInstances",
            "providerPools",
            "defaultProjectScripts",
          ]),
        });

        // Node B sets a machine override on settings-exec/defaultProjectScripts before syncing.
        yield* nodeB.sync.setMachineOverride({
          ns: "settings-exec",
          key: "defaultProjectScripts",
          enabled: true,
        });

        yield* syncLedgerEntries(nodeA.ledger, nodeB.ledger);
        yield* nodeB.sync.reconcileNow({ force: true });

        // Before approving provider-exec/claude-extra, Node B keeps builtinId in the pool
        // but withholds unapproved claude-extra, skips overridden defaultProjectScripts,
        // and does not nag for approval of overridden settings-exec/defaultProjectScripts.
        expect(nodeB.getSettings().providerPools[poolId]?.members.map((m) => m.instanceId)).toEqual(
          [builtinId],
        );
        expect(nodeB.getSettings().defaultProjectScripts).toEqual([]);
        const pendingBeforeEdit = yield* nodeB.sync.pendingApprovals();
        expect(
          pendingBeforeEdit.some(
            (p) => p.ns === "settings-exec" && p.key === "defaultProjectScripts",
          ),
        ).toBe(false);

        // Editing providerPools on Node B while claude-extra is withheld must preserve claude-extra
        // in the shared ledger and on Node A instead of dropping it across the fleet.
        const editedSettingsB: ServerSettings = {
          ...nodeB.getSettings(),
          providerPools: {
            ...nodeB.getSettings().providerPools,
            [poolId]: {
              ...nodeB.getSettings().providerPools[poolId]!,
              mode: "balanced_headroom",
            },
          } as ServerSettings["providerPools"],
        };
        nodeB.setSettings(editedSettingsB);
        yield* nodeB.sync.publishLocalSettingsChange({
          userSettings: editedSettingsB,
          explicitlyChangedKeys: new Set(["providerPools"]),
        });
        yield* syncLedgerEntries(nodeB.ledger, nodeA.ledger);
        yield* nodeA.sync.reconcileNow({ force: true });
        expect(nodeA.getSettings().providerPools[poolId]?.mode).toBe("balanced_headroom");
        expect(nodeA.getSettings().providerPools[poolId]?.members.map((m) => m.instanceId)).toEqual(
          [builtinId, execId, execId2],
        );

        // A second reconcile before approval must keep claude-extra withheld (even though Class A
        // provider/claude-extra already materialized) and avoid redundant settings writes.
        const callsAfterFirst = nodeB.getApplySettingsCalls();
        yield* nodeB.sync.reconcileNow({ force: true });
        expect(nodeB.getSettings().providerPools[poolId]?.members.map((m) => m.instanceId)).toEqual(
          [builtinId],
        );
        expect(nodeB.getApplySettingsCalls()).toBe(callsAfterFirst);

        // Once Node B approves provider-exec/claude-extra, projection immediately includes it in the pool.
        const pending = yield* nodeB.sync.pendingApprovals();
        const pendingExec = pending.find((p) => p.ns === "provider-exec" && p.key === execId);
        expect(pendingExec).toBeDefined();
        yield* nodeB.sync.approve({
          ns: "provider-exec",
          key: execId,
          execHash: pendingExec!.execHash,
        });
        expect(nodeB.getSettings().providerPools[poolId]?.members.map((m) => m.instanceId)).toEqual(
          [builtinId, execId],
        );

        // Even after approving settings-exec/defaultProjectScripts (if previously approved before override),
        // an active machine override keeps local defaultProjectScripts protected from remote updates.
        yield* nodeB.sync.resetToShared({ ns: "settings-exec", key: "defaultProjectScripts" });
        const pendingScripts = (yield* nodeB.sync.pendingApprovals()).find(
          (p) => p.ns === "settings-exec" && p.key === "defaultProjectScripts",
        );
        expect(pendingScripts).toBeDefined();
        yield* nodeB.sync.approve({
          ns: "settings-exec",
          key: "defaultProjectScripts",
          execHash: pendingScripts!.execHash,
        });
        expect(nodeB.getSettings().defaultProjectScripts).toHaveLength(1);
        yield* nodeB.sync.setMachineOverride({
          ns: "settings-exec",
          key: "defaultProjectScripts",
          enabled: true,
        });
        const updatedScriptsA: ServerSettings = {
          ...nodeA.getSettings(),
          defaultProjectScripts: [
            ...nodeA.getSettings().defaultProjectScripts,
            {
              id: "lint",
              name: "Lint",
              command: "vp run check",
              icon: "lint",
              runOnWorktreeCreate: false,
            },
          ],
        };
        nodeA.setSettings(updatedScriptsA);
        yield* nodeA.sync.publishLocalSettingsChange({
          userSettings: updatedScriptsA,
          explicitlyChangedKeys: new Set(["defaultProjectScripts"]),
        });
        yield* syncLedgerEntries(nodeA.ledger, nodeB.ledger);
        yield* nodeB.sync.reconcileNow({ force: true });
        expect(nodeB.getSettings().defaultProjectScripts).toHaveLength(1);
        expect(
          (yield* nodeB.sync.pendingApprovals()).some(
            (p) => p.ns === "settings-exec" && p.key === "defaultProjectScripts",
          ),
        ).toBe(false);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "Wave 1 end-to-end: rejectApproval hides until new execHash, Class B map deletions propagate, approveBatch/rejectBatch/revertEntry work, and isApplyingProjection is truthful",
    () =>
      Effect.gen(function* () {
        const nodeA = yield* makeNode({ environmentId: "env-w1-a", label: "Mac mini" });
        const nodeB = yield* makeNode({ environmentId: "env-w1-b", label: "MacBook Pro" });

        // isApplyingProjection starts false.
        expect(yield* nodeA.sync.isApplyingProjection).toBe(false);

        const mcpKeep = "linear" as McpServerName;
        const mcpDrop = "temp-mcp" as McpServerName;
        const tgKey = "tg-1" as keyof ServerSettings["textGenerators"];
        const settingsA: ServerSettings = {
          ...DEFAULT_SERVER_SETTINGS,
          mcpServers: {
            [mcpKeep]: {
              enabled: true,
              transport: { type: "http", url: "https://mcp.linear.app/v1", headers: [] },
            },
            [mcpDrop]: {
              enabled: true,
              transport: { type: "http", url: "https://temp.example.com/mcp", headers: [] },
            },
          },
          textGenerators: {
            [tgKey]: {
              kind: "openaiCompatible",
              label: "Fast TG",
              baseUrl: "https://api.openai.com/v1",
              apiKey: "",
              enabled: true,
            } as ServerSettings["textGenerators"][keyof ServerSettings["textGenerators"]],
          },
        };
        nodeA.setSettings(settingsA);
        yield* nodeA.sync.createProfile({ profileName: "Wave 1 Fleet" });
        yield* nodeA.sync.publishLocalSettingsChange({
          userSettings: settingsA,
          explicitlyChangedKeys: new Set(["mcpServers", "textGenerators"]),
        });
        const candB = yield* nodeB.sync.prepareJoin();
        const bundleB = yield* nodeA.sync.admitMember({ candidate: candB });
        yield* nodeB.sync.completeJoin(bundleB, { trustAdmitter: false });
        yield* syncLedgerEntries(nodeA.ledger, nodeB.ledger);
        yield* nodeB.sync.reconcileNow({ force: true });

        const pendingInitial = yield* nodeB.sync.pendingApprovals();
        const pKeep = pendingInitial.find((p) => p.ns === "mcp" && p.key === "linear");
        const pDrop = pendingInitial.find((p) => p.ns === "mcp" && p.key === "temp-mcp");
        const pTg = pendingInitial.find((p) => p.ns === "text-generator" && p.key === "tg-1");
        expect(pKeep).toBeDefined();
        expect(pDrop).toBeDefined();
        expect(pTg).toBeDefined();

        // Batch approve linear + tg-1, and reject temp-mcp.
        const batchRes = yield* nodeB.sync.approveBatch({
          items: [
            { ns: "mcp", key: "linear", execHash: pKeep!.execHash },
            { ns: "text-generator", key: "tg-1", execHash: pTg!.execHash },
          ],
        });
        expect(batchRes.approvedCount).toBe(2);
        expect(batchRes.failedCount).toBe(0);
        expect(nodeB.getSettings().mcpServers[mcpKeep]).toBeDefined();
        expect(nodeB.getSettings().textGenerators[tgKey]).toBeDefined();

        // Reject temp-mcp -> must disappear from pendingApprovals immediately!
        const rejBatch = yield* nodeB.sync.rejectBatch({
          items: [{ ns: "mcp", key: "temp-mcp", execHash: pDrop!.execHash }],
        });
        expect(rejBatch.rejectedCount).toBe(1);
        expect(
          (yield* nodeB.sync.pendingApprovals()).some(
            (p) => p.ns === "mcp" && p.key === "temp-mcp",
          ),
        ).toBe(false);

        // Update linear on Node A -> Node B approves v2 -> then revertEntry restores v1!
        const settingsAV2: ServerSettings = {
          ...settingsA,
          mcpServers: {
            [mcpKeep]: {
              enabled: true,
              transport: { type: "http", url: "https://mcp.linear.app/v2", headers: [] },
            },
          },
          textGenerators: {},
        };
        nodeA.setSettings(settingsAV2);
        yield* nodeA.sync.publishLocalSettingsChange({
          userSettings: settingsAV2,
          explicitlyChangedKeys: new Set(["mcpServers", "textGenerators"]),
        });
        yield* syncLedgerEntries(nodeA.ledger, nodeB.ledger);
        yield* nodeB.sync.reconcileNow({ force: true });

        // Bug #2: deleted textGenerator `tg-1` was removed from Node B!
        expect(nodeB.getSettings().textGenerators[tgKey]).toBeUndefined();

        // Approve linear v2 on Node B.
        const pKeepV2 = (yield* nodeB.sync.pendingApprovals()).find(
          (p) => p.ns === "mcp" && p.key === "linear",
        );
        expect(pKeepV2).toBeDefined();
        yield* nodeB.sync.approve({
          ns: "mcp",
          key: "linear",
          execHash: pKeepV2!.execHash,
        });
        const linearTransportV2 = nodeB.getSettings().mcpServers[mcpKeep]?.transport;
        expect(linearTransportV2?.type === "http" ? linearTransportV2.url : undefined).toBe(
          "https://mcp.linear.app/v2",
        );

        // Revert linear -> restores v1 approval & re-projects v1!
        const revertRes = yield* nodeB.sync.revertEntry({ ns: "mcp", key: "linear" });
        expect(revertRes.reverted).toBe(true);
        expect(revertRes.execHash).toBe(pKeep!.execHash);
        const linearTransportV1 = nodeB.getSettings().mcpServers[mcpKeep]?.transport;
        expect(linearTransportV1?.type === "http" ? linearTransportV1.url : undefined).toBe(
          "https://mcp.linear.app/v1",
        );

        // Security regressions: non-Class-B targets are rejected on approve/reject/revert,
        // missing entries fail reject with approval_not_found (never writing wildcard "reject"),
        // and rejected entries must not inflate attention() / status().attentionCount.
        const badApprove = yield* nodeB.sync
          .approve({ ns: "profile", key: "meta", execHash: "a".repeat(64) })
          .pipe(Effect.flip);
        expect(badApprove.reason).toBe("invalid_input");
        const badRevert = yield* nodeB.sync
          .revertEntry({ ns: "profile", key: "meta" })
          .pipe(Effect.flip);
        expect(badRevert.reason).toBe("invalid_input");
        const missingReject = yield* nodeB.sync
          .rejectApproval({ ns: "mcp", key: "non-existent" })
          .pipe(Effect.flip);
        expect(missingReject.reason).toBe("approval_not_found");
        // Rejected `temp-mcp` MUST NOT appear in attentionItems() or inflate attentionCount!
        const attnB = yield* nodeB.sync.attentionItems();
        expect(attnB.some((item) => item.ns === "mcp" && item.key === "temp-mcp")).toBe(false);

        // MCP OAuth single-refresher coordinator regressions:
        // On a 2-laptop (0 alwaysOn) fleet, exactly ONE deterministic member owns refreshAhead.
        const coordA = yield* nodeA.sync.getMcpOAuthCoordinator();
        const coordB = yield* nodeB.sync.getMcpOAuthCoordinator();
        yield* nodeA.sync.setCredentialSync({ enabled: true });
        yield* syncLedgerEntries(nodeA.ledger, nodeB.ledger);
        yield* nodeB.sync.reconcileNow({ force: true });
        const ownerA = yield* coordA.shouldArmBackgroundRefresh("mcp-client-oauth-testkey");
        const ownerB = yield* coordB.shouldArmBackgroundRefresh("mcp-client-oauth-testkey");
        expect(ownerA !== ownerB).toBe(true);
        const nonOwnerCoord = ownerA ? coordB : coordA;
        // Non-owner MUST defer when expired < grace, and break idle-owner deadlock at >= 120s.
        expect(
          yield* nonOwnerCoord.beforeOnDemandRefresh({
            secretKey: "mcp-client-oauth-testkey",
            expiredMsAgo: 10_000,
            refused: false,
          }),
        ).toBe("defer");
        expect(
          yield* nonOwnerCoord.beforeOnDemandRefresh({
            secretKey: "mcp-client-oauth-testkey",
            expiredMsAgo: 130_000,
            refused: false,
          }),
        ).toBe("allow");

        // Held/unapproved theme-css MUST NOT be tombstoned when publishLocalThemeChange sends css: null.
        const sampleTheme = {
          version: 1 as const,
          name: "Sunset",
          appearance: "dark" as const,
        };
        yield* nodeA.sync.publishLocalThemeChange({
          themeId: "sunset",
          theme: sampleTheme,
          css: "body { color: orange; }",
        });
        yield* syncLedgerEntries(nodeA.ledger, nodeB.ledger);
        yield* nodeB.sync.reconcileNow({ force: true });
        // Node B has NOT approved theme-css/sunset; watcher seeing disk without CSS must not tombstone it!
        yield* nodeB.sync.publishLocalThemeChange({
          themeId: "sunset",
          theme: sampleTheme,
          css: null,
        });
        const cssOnB = yield* nodeB.ledger.getEntry("theme-css", "sunset");
        expect(cssOnB?.deleted).toBe(0);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "Wave 2: auto-publishes filtered non-loopback origins & persistent-v1, enforces Client Prefs V2 denylist/quotas/dual-write + live stream, publishes single-writer member digests, and issues/revokes vouched client sessions",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(1_760_000_000_000);
        const realAuthLayerB = EnvironmentAuth.layer.pipe(
          Layer.provide(ManagedPolicy.layerTest()),
          Layer.provideMerge(SqlitePersistence.layerMemory),
          Layer.provide(ServerSecretStore.layer),
          Layer.provide(ServerEnvironment.layerIdentity),
          Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "oni-w2-vouch-" })),
          Layer.provide(NodeCrypto.layer),
        );
        const authServicesB = yield* Layer.build(realAuthLayerB);
        const authB = Context.get(authServicesB, EnvironmentAuth.EnvironmentAuth);

        const settingsA = yield* Ref.make<ServerSettings>({
          ...DEFAULT_SERVER_SETTINGS,
          branchNamePrefix: "w2/",
        });
        const settingsB = yield* Ref.make<ServerSettings>({ ...DEFAULT_SERVER_SETTINGS });

        const nodeA = yield* makeNode({
          environmentId: EnvironmentId.make("env-w2-a"),
          label: "Mac mini W2",
          options: {
            resolveDirectOrigins: () =>
              Effect.succeed([
                { kind: "lan", httpBaseUrl: "http://127.0.0.1:3773/" },
                { kind: "lan", httpBaseUrl: "http://0.0.0.0:3773/" },
                { kind: "lan", httpBaseUrl: "http://192.168.1.40:3773/" },
                { kind: "tailnet", httpBaseUrl: "http://mac-mini.tail123.ts.net:3773/" },
                { kind: "tailnet", httpBaseUrl: "https://mac-mini.tail123.ts.net:8443/" },
                { kind: "lan", httpBaseUrl: "https://public.example.com:443/" },
              ]),
            hooks: {
              getServerSettings: () => Ref.get(settingsA),
              applyServerSettings: (next) => Ref.set(settingsA, next),
            },
          },
        });
        const nodeB = yield* makeNode({
          environmentId: EnvironmentId.make("env-w2-b"),
          label: "MacBook Pro W2",
          options: {
            hooks: {
              getServerSettings: () => Ref.get(settingsB),
              applyServerSettings: (next) => Ref.set(settingsB, next),
            },
          },
        }).pipe(Effect.provideService(EnvironmentAuth.EnvironmentAuth, authB));

        // 1. Origins auto-publishing filters loopback/public URLs, orders tailnet HTTPS first, and advertises persistent-v1.
        yield* nodeA.sync.createProfile({ profileName: "Wave 2 Fleet" });
        const membersOnA = yield* nodeA.sync.members();
        expect(membersOnA).toHaveLength(1);
        expect(membersOnA[0]!.origins).toEqual([
          "https://mac-mini.tail123.ts.net:8443",
          "http://192.168.1.40:3773",
        ]);
        expect(membersOnA[0]!.capabilities).toEqual([PROFILE_SYNC_CAPABILITY_PERSISTENT_V1]);

        // Join Node B into the profile.
        const prepB = yield* nodeB.sync.prepareJoin();
        const bundle = yield* nodeA.sync.admitMember({ candidate: prepB });
        yield* nodeB.sync.completeJoin(bundle, { keepLocalOverrides: false });
        yield* syncLedgerEntries(nodeA.ledger, nodeB.ledger);
        yield* syncLedgerEntries(nodeB.ledger, nodeA.ledger);

        // 2. Client Prefs V2: live stream snapshot + change events + dual-write + device overrides + denylist + value limit.
        const streamEvents: Array<{
          readonly kind: string;
          readonly namespaces: ReadonlyArray<string>;
          readonly entries?: Readonly<
            Record<string, { readonly value: unknown; readonly deleted?: boolean }>
          >;
          readonly deviceOverrides?: Readonly<
            Record<string, { readonly value: unknown; readonly deleted?: boolean }>
          >;
        }> = [];
        const snapshotReady = yield* Deferred.make<void>();
        const firstChangeDeferred = yield* Deferred.make<void>();
        const subFiber = yield* Effect.forkScoped(
          nodeA.sync.subscribeClientPrefs({ clientInstallId: "laptop-1" }).pipe(
            Stream.take(2),
            Stream.runForEach((event) =>
              Effect.gen(function* () {
                streamEvents.push(event);
                if (event.kind === "snapshot") {
                  yield* Deferred.succeed(snapshotReady, undefined);
                } else if (event.kind === "changed") {
                  yield* Deferred.succeed(firstChangeDeferred, undefined);
                }
              }),
            ),
          ),
        );
        yield* Deferred.await(snapshotReady);

        // Write profile-scoped client preferences and a device override.
        const writeRes = yield* nodeA.sync.writeClientPrefs({
          clientInstallId: "laptop-1",
          entries: [
            { key: "language", value: "vi" },
            { key: "appearance", value: { mode: "dark", dark: "sunset" } },
            { key: "fontSizePx", value: 15, scope: "device" },
          ],
        });
        expect(writeRes.writtenKeys).toEqual(["language", "appearance", "fontSizePx"]);

        const storedLang = yield* nodeA.ledger.getEntry("client-pref", "language");
        expect(storedLang).not.toBeNull();
        expect(decodeEntryJsonPayload(storedLang!.value)).toBe("vi");

        // Live stream received initial snapshot + changed event with fresh entries & deviceOverrides.
        yield* Deferred.await(firstChangeDeferred);
        yield* Fiber.join(subFiber);
        expect(streamEvents.map((e) => e.kind)).toEqual(["snapshot", "changed"]);
        expect(streamEvents[1]?.entries?.appearance?.value).toEqual({
          mode: "dark",
          dark: "sunset",
        });
        expect(streamEvents[1]?.deviceOverrides?.fontSizePx?.value).toBe(15);

        // Tier C security denylist (including case-insensitive nested segments) & prototype keys are rejected outright.
        for (const badKey of [
          "remoteDesktopHostEnabled",
          "nested/RemoteDesktopHostEnabled/flag",
          "__proto__",
          "foo/constructor",
          "bar.prototype",
        ]) {
          const deniedRes = yield* Effect.result(
            nodeA.sync.writeClientPrefs({
              entries: [{ key: badKey, value: true }],
            }),
          );
          expect(deniedRes._tag).toBe("Failure");
          if (deniedRes._tag === "Failure") {
            expect(deniedRes.failure.reason).toBe("invalid_input");
          }
        }

        // Deleting a nonexistent key does not author a spam tombstone.
        const noopDelete = yield* nodeA.sync.writeClientPrefs({
          entries: [{ key: "neverExistedPref", deleted: true }],
        });
        expect(noopDelete.writtenKeys).toEqual([]);
        expect(yield* nodeA.ledger.getEntry("client-pref", "neverExistedPref")).toBeNull();

        // Per-value 64 KiB cap is enforced.
        const oversizedRes = yield* Effect.result(
          nodeA.sync.writeClientPrefs({
            entries: [{ key: "bigPref", value: "x".repeat(70 * 1024) }],
          }),
        );
        expect(oversizedRes._tag).toBe("Failure");

        // Pre-upgrade on-disk `ns:"client"` shared rows remain readable via readClientPrefs until
        // superseded or tombstoned in `client-pref`.
        yield* nodeA.ledger.authorEntry({
          ns: "client",
          key: "diffLayout",
          value: new TextEncoder().encode(JSON.stringify("split")),
          wallNowMs: 1_760_000_000_100,
          signPrivDer: (yield* nodeA.crypto.loadMemberKeys()).pipe(Option.getOrThrow).signPrivDer,
        });
        const withLegacyFallback = yield* nodeA.sync.readClientPrefs();
        expect(withLegacyFallback.entries.diffLayout?.value).toBe("split");

        // Credential-bearing browserCustomSearchUrl templates are rejected at the sync boundary.
        const credSearchRes = yield* Effect.result(
          nodeA.sync.writeClientPrefs({
            entries: [
              {
                key: "browserCustomSearchUrl",
                value: "https://user:pass@search.internal/?q=%s",
              },
            ],
          }),
        );
        expect(credSearchRes._tag).toBe("Failure");

        // Tombstone deletion propagates cleanly in readClientPrefs with deleted: true.
        yield* nodeA.sync.writeClientPrefs({
          entries: [{ key: "appearance", deleted: true }],
        });
        const afterDelete = yield* nodeA.sync.readClientPrefs({ clientInstallId: "laptop-1" });
        expect(afterDelete.entries.appearance?.deleted).toBe(true);
        expect(afterDelete.deviceOverrides.fontSizePx?.value).toBe(15);

        // 3. Member digests are published, readable via listMemberDigests, and enforce single-writer key=originMemberId.
        const digestsOnA = yield* nodeA.sync.listMemberDigests();
        expect(digestsOnA.digests.length).toBeGreaterThanOrEqual(1);
        const selfDigestA = digestsOnA.digests.find((d) => d.environmentId === "env-w2-a");
        expect(selfDigestA).toBeDefined();
        expect(selfDigestA!.settingsHashes.branchNamePrefix).toBeDefined();

        const statusA = yield* nodeA.sync.status();
        const statusB = yield* nodeB.sync.status();
        const spoofDigest = yield* Effect.result(
          nodeA.ledger.authorEntry({
            ns: "member-digest",
            key: statusB.memberId!,
            value: new TextEncoder().encode("{}"),
            wallNowMs: 1_760_000_000_500,
            signPrivDer: (yield* nodeA.crypto.loadMemberKeys()).pipe(Option.getOrThrow).signPrivDer,
          }),
        );
        expect(spoofDigest._tag).toBe("Failure");

        // 4. Narrow vouched client session: strips access:* scopes, binds sourceSessionId, blocks replay, and revokes on removal!
        const vouchRes = yield* nodeA.sync.vouchClientSession(
          {
            targetMemberId: statusB.memberId!,
            clientLabel: "Cong's iPhone",
            scopes: [AuthSettingsWriteScope, AuthAccessWriteScope],
          },
          { sessionId: "sess-parent-1", scopes: [...AuthStandardClientScopes] },
        );
        expect(vouchRes.voucher.voucherMemberId).toBe(statusA.memberId);
        expect(vouchRes.voucher.targetMemberId).toBe(statusB.memberId);
        expect(vouchRes.voucher.sourceSessionId).toBe("sess-parent-1");
        expect(vouchRes.voucher.scopes).toEqual([AuthSettingsWriteScope]);

        const exchanged = yield* nodeB.sync.redeemSessionVoucher({
          voucher: vouchRes.voucher,
          signatureB64: vouchRes.signatureB64,
          client: { deviceType: "mobile" },
        });
        expect(exchanged.access_token.length).toBeGreaterThan(0);
        const sessionsBeforeRemove = yield* authB.listSessions();
        const vouchedSession = sessionsBeforeRemove.find(
          (s) => s.subject === `profile-vouch:${statusA.memberId}:sess-parent-1`,
        );
        expect(vouchedSession).toBeDefined();
        expect(vouchedSession!.client.label).toContain("Cong's iPhone");
        expect(vouchedSession!.scopes).not.toContain(AuthAccessWriteScope);

        // Replay of the exact same nonce MUST be rejected.
        const replayRes = yield* Effect.result(
          nodeB.sync.redeemSessionVoucher({
            voucher: vouchRes.voucher,
            signatureB64: vouchRes.signatureB64,
          }),
        );
        expect(replayRes._tag).toBe("Failure");

        // Removing Node A revokes every session Node A vouched for on Node B and purges A's member-digest (never re-authoring under B)!
        expect(yield* nodeB.ledger.getEntry("member-digest", statusA.memberId!)).not.toBeNull();
        const removeRes = yield* nodeB.sync.removeMember({
          memberId: statusA.memberId!,
          keepAdmitted: [],
          revokeSessions: true,
        });
        expect(removeRes.revokedSessionCount).toBe(1);
        expect(yield* nodeB.ledger.getEntry("member-digest", statusA.memberId!)).toBeNull();
        const sessionsAfterRemove = yield* authB.listSessions();
        expect(
          sessionsAfterRemove.some((s) =>
            s.subject.startsWith(`profile-vouch:${statusA.memberId}`),
          ),
        ).toBe(false);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "Wave 2: dials roster member with empty self.origins via internal PeerLinks URL route",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(1_760_000_000_000);
        const testScope = yield* Effect.scope;
        let dialedUrl: string | null = null;
        const envBId = EnvironmentId.make("env-peerlink-b");
        const peerLinkStub = Layer.succeed(
          PeerLinks.PeerLinks,
          PeerLinks.PeerLinks.of({
            link: () =>
              Effect.fail(new PeerLinkError({ reason: "storage", message: "unused in test" })),
            linkUnlessLinked: () =>
              Effect.fail(new PeerLinkError({ reason: "storage", message: "unused in test" })),
            list: Effect.succeed([]),
            names: Effect.succeed([]),
            get: (envId) =>
              Effect.succeed(
                envId === envBId
                  ? Option.some({
                      environmentId: envBId,
                      label: "Linked Mac mini",
                      urls: ["http://100.64.0.9:3773/"],
                      access: "full-access" as const,
                      linkedAt: DateTime.makeUnsafe(1_760_000_000_000),
                      expiresAt: DateTime.makeUnsafe(1_760_086_400_000),
                      lastReachedAt: null,
                      lastError: null,
                    })
                  : Option.none(),
              ),
            unlink: () => Effect.succeed({ removed: false, endedThere: false }),
            resolve: () =>
              Effect.fail(new PeerLinkError({ reason: "unreachable", message: "unused in test" })),
            recordOutcome: () => Effect.void,
            recordExpiry: () => Effect.void,
          }),
        );

        const nodeB = yield* makeNode({
          environmentId: envBId,
          label: "PeerLink Target B",
        });
        const nodeA = yield* makeNode({
          environmentId: EnvironmentId.make("env-peerlink-a"),
          label: "PeerLink Dialer A",
          options: {
            persistentEnabled: false,
            dialStream: (url) =>
              Effect.gen(function* () {
                dialedUrl = url;
                const [streamA, streamB] = createMemoryByteStreamPair();
                const ctxB = yield* nodeB.sync.getTransportContext().pipe(
                  Effect.mapError(
                    (cause) =>
                      new ProfileTransportError({
                        reason: "connect_failed",
                        detail: "Failed to read peer transport context.",
                        cause,
                      }),
                  ),
                );
                yield* Effect.forkIn(testScope)(
                  syncSession(
                    streamB,
                    "responder",
                    ctxB!.ledger,
                    ctxB!.keys,
                    ctxB!.sessionOptions,
                  ).pipe(Effect.ignore),
                );
                return streamA;
              }),
          },
        }).pipe(Effect.provide(peerLinkStub));

        yield* nodeA.sync.createProfile({ profileName: "PeerLink Route Fleet" });
        const prepB = yield* nodeB.sync.prepareJoin();
        const bundle = yield* nodeA.sync.admitMember({ candidate: prepB });
        // Node B joins with empty origins: []!
        yield* nodeB.sync.completeJoin(bundle, { origins: [], keepLocalOverrides: false });
        yield* syncLedgerEntries(nodeB.ledger, nodeA.ledger);

        const reconcileRes = yield* nodeA.sync.reconcileNow({ force: true });
        expect(dialedUrl).toBe("http://100.64.0.9:3773");
        expect(reconcileRes.syncedPeers).toBe(1);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "Wave 2: persistent session reports truthful connectedPeerCount=1 and pushes local clientPrefs edits live via 50ms coalesced nudge to peer subscribeClientPrefs stream",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(1_760_000_000_000);
        const testScope = yield* Effect.scope;
        const responderConnected = yield* Deferred.make<void>();
        const nodeB = yield* makeNode({
          environmentId: EnvironmentId.make("env-live-b"),
          label: "Live Peer B",
          options: { persistentEnabled: false },
        });
        const nodeA = yield* makeNode({
          environmentId: EnvironmentId.make("env-live-a"),
          label: "Live Peer A",
          options: {
            persistentEnabled: true,
            plannedReconnectMs: 60_000,
            keepaliveIntervalMs: 0,
            higherIdDialGraceMs: 0,
            dialPersistentStream: () =>
              Effect.gen(function* () {
                const [streamA, streamB] = createMemoryByteStreamPair();
                const ctxB = yield* nodeB.sync.getTransportContext().pipe(
                  Effect.mapError(
                    (cause) =>
                      new ProfileTransportError({
                        reason: "connect_failed",
                        detail: "Failed to read peer transport context.",
                        cause,
                      }),
                  ),
                );
                yield* Effect.forkIn(testScope)(
                  Effect.scoped(
                    Effect.gen(function* () {
                      const handleB = yield* startPersistentSyncSession(
                        streamB,
                        "responder",
                        ctxB!.ledger,
                        ctxB!.keys,
                        {
                          ...ctxB!.sessionOptions,
                          mode: "persistent",
                          plannedReconnectMs: 0,
                          keepaliveIntervalMs: 0,
                        },
                      );
                      yield* Deferred.succeed(responderConnected, undefined);
                      yield* handleB.awaitClosed;
                    }),
                  ).pipe(Effect.ignore),
                );
                return streamA;
              }),
          },
        });

        yield* nodeA.sync.createProfile({ profileName: "Live Push Fleet" });
        const prepB = yield* nodeB.sync.prepareJoin();
        const bundle = yield* nodeA.sync.admitMember({ candidate: prepB });
        yield* nodeB.sync.completeJoin(bundle, {
          origins: ["http://192.168.1.99:3773"],
          keepLocalOverrides: false,
        });
        yield* syncLedgerEntries(nodeB.ledger, nodeA.ledger);

        // Kick off persistent session via reconcileNow and advance TestClock for deterministic handshake.
        const reconcileFiber = yield* Effect.forkScoped(nodeA.sync.reconcileNow({ force: false }));
        yield* TestClock.adjust(Duration.millis(600));
        yield* Deferred.await(responderConnected);
        yield* Fiber.join(reconcileFiber);
        expect((yield* nodeA.sync.status()).connectedPeerCount).toBe(1);
        expect((yield* nodeB.sync.status()).connectedPeerCount).toBe(1);
        expect((yield* nodeA.sync.members()).some((m) => !m.isSelf && m.connected)).toBe(true);

        // Subscribe on Node B, wait for initial snapshot, then author a V2 pref on Node A -> converges live!
        const snapshotReadyB = yield* Deferred.make<void>();
        const receivedLive = yield* Deferred.make<unknown>();
        const subFiber = yield* Effect.forkScoped(
          nodeB.sync
            .subscribeClientPrefs()
            .pipe(
              Stream.runForEach((event) =>
                event.kind === "snapshot"
                  ? Deferred.succeed(snapshotReadyB, undefined).pipe(Effect.asVoid)
                  : event.kind === "changed" && event.entries?.["liveThemeMode"]?.value === "sunset"
                    ? Deferred.succeed(receivedLive, event.entries["liveThemeMode"].value).pipe(
                        Effect.asVoid,
                      )
                    : Effect.void,
              ),
            ),
        );
        yield* Deferred.await(snapshotReadyB);

        yield* nodeA.sync.writeClientPrefs({
          entries: [{ key: "liveThemeMode", value: "sunset" }],
        });
        // Advance TestClock past the 50ms direct nudge coalesce window so Node A pushes to Node B.
        yield* TestClock.adjust(Duration.millis(100));

        const liveVal = yield* Deferred.await(receivedLive);
        yield* Fiber.interrupt(subFiber);
        expect(liveVal).toBe("sunset");

        // Removing Node B immediately tears down Node A's active persistent session (connectedPeerCount -> 0).
        const statusB = yield* nodeB.sync.status();
        yield* nodeA.sync.removeMember({
          memberId: statusB.memberId!,
          keepAdmitted: [],
          revokeSessions: true,
        });
        expect((yield* nodeA.sync.status()).connectedPeerCount).toBe(0);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "Wave 3: directional member_exec_trust, 1-click revert after trusted auto-apply, peer-link ceiling, removeMember rollback & revoke checklist, default syncCredentials, and half-wired resource publishers",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(1_760_000_000_000);
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const baseDirA = yield* fs.makeTempDirectoryScoped({ prefix: "oni-w3-a-" });
        const baseDirB = yield* fs.makeTempDirectoryScoped({ prefix: "oni-w3-b-" });
        const configLayerA = Layer.fresh(ServerConfig.layerTest(baseDirA, baseDirA));
        const configLayerB = Layer.fresh(ServerConfig.layerTest(baseDirB, baseDirB));

        const appliedPluginsB: Array<string> = [];
        const appliedWorkflowsB: Array<{
          readonly key: string;
          readonly triggersEnabled: boolean;
        }> = [];
        const appliedKeybindingsB: Array<string> = [];

        const claudeId = ProviderInstanceId.make("claude-w3");
        const mcpFromA = "linear" as McpServerName;
        const mcpStaticA = "github-mcp" as McpServerName;
        const mcpFromB = "laptop-mcp" as McpServerName;
        const initialSettingsA: ServerSettings = {
          ...DEFAULT_SERVER_SETTINGS,
          providerInstances: {
            [claudeId]: {
              driver: ProviderDriverKind.make("claudeAgent"),
              displayName: "Claude W3",
              enabled: true,
              environment: [
                {
                  name: "ANTHROPIC_API_KEY",
                  value: "sk-ant-top-secret-never-leak",
                  sensitive: true,
                },
              ],
            },
          },
          mcpServers: {
            [mcpFromA]: {
              enabled: true,
              transport: {
                type: "http",
                url: "https://mcp.linear.app/v1",
                headers: [{ name: "Authorization", value: "Bearer lin-secret", sensitive: true }],
              },
            },
            [mcpStaticA]: {
              enabled: true,
              transport: {
                type: "http",
                url: "https://api.githubcopilot.com/mcp",
                headers: [
                  { name: "Authorization", value: "Bearer ghp-static-secret", sensitive: true },
                ],
              },
            },
          },
          cloudSpeechCredentials: {
            ...DEFAULT_SERVER_SETTINGS.cloudSpeechCredentials,
            openai: "sk-speech-secret",
          },
        };

        const nodeA = yield* makeNode({
          environmentId: "env-w3-a",
          label: "Mac mini W3",
          initialSettings: initialSettingsA,
          rawStoredSettings: initialSettingsA as unknown as Record<string, unknown>,
        }).pipe(Effect.provide(configLayerA));
        const nodeB = yield* makeNode({
          environmentId: "env-w3-b",
          label: "MacBook Pro W3",
          options: {
            hooks: {
              applyPlugin: ({ id }) =>
                Effect.sync(() => {
                  appliedPluginsB.push(id);
                }),
              applyWorkflow: ({ workflowKey, payload, localMemberId }) =>
                Effect.sync(() => {
                  appliedWorkflowsB.push({
                    key: workflowKey,
                    triggersEnabled: payload.runsOn === localMemberId,
                  });
                }),
              applyKeybindingDeltas: ({ platform, entries }) =>
                Effect.sync(() => {
                  appliedKeybindingsB.push(`${platform}:${entries.length}`);
                }),
            },
          },
        }).pipe(Effect.provide(configLayerB));

        // 1. New personal profiles default syncCredentials: true!
        const statusA = yield* nodeA.sync.createProfile({ profileName: "Wave 3 Fleet" });
        expect(statusA.syncCredentials).toBe(true);
        const memberA = statusA.memberId!;

        // 2. Joiner (Node B) automatically trusts admitter (Node A) on unmanaged profile!
        const candB = yield* nodeB.sync.prepareJoin();
        const bundleB = yield* nodeA.sync.admitMember({ candidate: candB });
        const statusB = yield* nodeB.sync.completeJoin(bundleB);
        const memberB = statusB.memberId!;

        // Verify directional trust: B trusts A, A does NOT trust B.
        const trustOnB = yield* nodeB.sync.listMemberExecTrust();
        expect(trustOnB.grants.map((g) => g.originMemberId)).toEqual([memberA]);
        const trustOnA = yield* nodeA.sync.listMemberExecTrust();
        expect(trustOnA.grants).toEqual([]);

        // Node B auto-applied Node A's Class B `mcp/linear` immediately with zero manual approval!
        expect(nodeB.getSettings().mcpServers[mcpFromA]).toBeDefined();
        expect(
          (yield* nodeB.sync.pendingApprovals()).some((p) => p.ns === "mcp" && p.key === "linear"),
        ).toBe(false);

        // Node A updates `mcp/linear` to v2 -> Node B auto-applies v2 AND 1-click revertEntry restores v1!
        const settingsAV2: ServerSettings = {
          ...nodeA.getSettings(),
          mcpServers: {
            ...nodeA.getSettings().mcpServers,
            [mcpFromA]: {
              enabled: true,
              transport: {
                type: "http",
                url: "https://mcp.linear.app/v2",
                headers: [{ name: "Authorization", value: "Bearer lin-secret", sensitive: true }],
              },
            },
          },
        };
        nodeA.setSettings(settingsAV2);
        yield* nodeA.sync.publishLocalSettingsChange({
          userSettings: settingsAV2,
          explicitlyChangedKeys: new Set(["mcpServers"]),
        });
        yield* syncLedgerEntries(nodeA.ledger, nodeB.ledger);
        yield* nodeB.sync.reconcileNow({ force: true });
        const trV2 = nodeB.getSettings().mcpServers[mcpFromA]?.transport;
        expect(trV2?.type === "http" ? trV2.url : undefined).toBe("https://mcp.linear.app/v2");

        const revertB = yield* nodeB.sync.revertEntry({ ns: "mcp", key: "linear" });
        expect(revertB.reverted).toBe(true);
        const trV1 = nodeB.getSettings().mcpServers[mcpFromA]?.transport;
        expect(trV1?.type === "http" ? trV1.url : undefined).toBe("https://mcp.linear.app/v1");

        // 3. Hard boundary NEVER auto-applies even from a trusted member (remote-URL theme-css).
        yield* nodeA.sync.publishLocalThemeChange({
          themeId: "remote-bg",
          theme: { version: 1, name: "Remote BG", appearance: "dark" },
          css: "body { background: url(https://cdn.example.com/bg.png); }",
        });
        yield* syncLedgerEntries(nodeA.ledger, nodeB.ledger);
        yield* nodeB.sync.reconcileNow({ force: true });
        expect(
          (yield* nodeB.sync.pendingApprovals()).some(
            (p) => p.ns === "theme-css" && p.key === "remote-bg",
          ),
        ).toBe(true);

        // 4. Reverse direction (B -> A): A does NOT trust B -> Class B MCP held, peer-link ceiling clamped to "auto".
        const settingsBWithMcp: ServerSettings = {
          ...nodeB.getSettings(),
          mcpServers: {
            ...nodeB.getSettings().mcpServers,
            [mcpFromB]: {
              enabled: true,
              transport: { type: "http", url: "https://laptop-mcp.example.com", headers: [] },
            },
          },
        };
        nodeB.setSettings(settingsBWithMcp);
        yield* nodeB.sync.publishLocalSettingsChange({
          userSettings: settingsBWithMcp,
          explicitlyChangedKeys: new Set(["mcpServers"]),
        });
        yield* syncLedgerEntries(nodeB.ledger, nodeA.ledger);
        yield* nodeA.sync.reconcileNow({ force: true });
        expect(nodeA.getSettings().mcpServers[mcpFromB]).toBeUndefined();
        expect(
          (yield* nodeA.sync.pendingApprovals()).some(
            (p) => p.ns === "mcp" && p.key === "laptop-mcp",
          ),
        ).toBe(true);
        expect(
          yield* nodeA.sync.resolvePeerLinkRuntimeModeCeiling({
            environmentId: EnvironmentId.make("env-w3-b"),
          }),
        ).toBe("auto");

        // Granting directional trust on A for B unblocks laptop-mcp AND lifts peer-link ceiling!
        yield* nodeA.sync.setMemberExecTrust({ originMemberId: memberB, enabled: true });
        expect(nodeA.getSettings().mcpServers[mcpFromB]).toBeDefined();
        expect(
          yield* nodeA.sync.resolvePeerLinkRuntimeModeCeiling({
            environmentId: EnvironmentId.make("env-w3-b"),
          }),
        ).toBeUndefined();

        // 5. Half-wired resources: plugins, workflows with runsOn, machine instructions, keybinding echo guard.
        const pluginBytes = UTF8_ENCODER.encode("export default {};");
        const pluginHash = sha256Hex(pluginBytes);
        yield* nodeA.sync.publishLocalPluginChange({
          plugins: [
            {
              id: PluginId.make("acme-plugin"),
              payload: {
                id: PluginId.make("acme-plugin"),
                kind: "bundle",
                contentHash: pluginHash,
                manifest: [
                  {
                    path: "index.js",
                    executable: false,
                    sha256: pluginHash,
                    size: pluginBytes.byteLength,
                  },
                ],
              },
              blobs: new Map([[pluginHash, pluginBytes]]),
            },
          ],
          deletedIds: [],
        });

        const workflowsDirA = path.join(baseDirA, "workflows");
        yield* fs.makeDirectory(workflowsDirA, { recursive: true });
        yield* fs.writeFileString(
          path.join(workflowsDirA, "nightly.ts"),
          "export default { name: 'nightly' };\n",
        );
        const wfPub = yield* nodeA.sync.publishLocalWorkflowChange({
          name: "nightly.ts",
          runsOn: memberA,
        });
        expect(wfPub.published).toBe(true);

        yield* nodeA.sync.publishLocalMachineInstruction({ text: "Mac mini has GPU and docker." });
        yield* nodeB.sync.publishLocalMachineInstruction({ text: "MacBook Pro is mobile laptop." });

        yield* syncLedgerEntries(nodeA.ledger, nodeB.ledger);
        yield* syncLedgerEntries(nodeB.ledger, nodeA.ledger);
        yield* nodeB.sync.reconcileNow({ force: true });

        expect(appliedPluginsB).toContain("acme-plugin");
        // Node B is NOT the designated runsOn host (memberA) -> workflow materialized with triggersEnabled: false!
        expect(appliedWorkflowsB).toContainEqual({ key: "nightly.ts", triggersEnabled: false });

        // Changing runsOn on an existing workflow from a trusted member STILL holds for manual approval!
        yield* nodeA.sync.publishLocalWorkflowChange({
          name: "nightly.ts",
          runsOn: memberB,
        });
        yield* syncLedgerEntries(nodeA.ledger, nodeB.ledger);
        yield* nodeB.sync.reconcileNow({ force: true });
        expect(
          (yield* nodeB.sync.pendingApprovals()).some(
            (p) => p.ns === "workflow" && p.key === "nightly.ts",
          ),
        ).toBe(true);

        // Machine instructions list shows both self & peer, and rejects spoofed cross-member keys.
        const machineInstrB = yield* nodeB.sync.listMachineInstructions();
        expect(machineInstrB.entries).toHaveLength(2);
        expect(machineInstrB.entries.find((e) => e.memberId === memberA)?.text).toBe(
          "Mac mini has GPU and docker.",
        );
        expect(machineInstrB.entries.find((e) => e.memberId === memberB)?.isSelf).toBe(true);

        // Keybinding disk-watcher echo suppression: projecting keybindings then calling
        // publishLocalKeybindingDeltas({ fromDiskWatcher: true }) with the same delta is a no-op.
        const kbDelta = [
          {
            ruleKey: "chat-new-8",
            rule: { key: "mod+shift+8", command: "chat.new" },
          },
        ] as const;
        yield* nodeA.sync.publishLocalKeybindingDeltas({
          platform: "mac",
          entries: kbDelta,
        });
        yield* syncLedgerEntries(nodeA.ledger, nodeB.ledger);
        yield* nodeB.sync.reconcileNow({ force: true });
        expect(appliedKeybindingsB).toContain("mac:1");
        const echoKb = yield* nodeB.sync.publishLocalKeybindingDeltas({
          platform: "mac",
          entries: kbDelta,
          fromDiskWatcher: true,
        });
        expect(echoKb.publishedCount).toBe(0);

        // 6. removeMember with rollbackRecentExecEntries: revokes trust, rolls back B's recent Class B entry,
        //    purges B's machine instructions, and returns staticTokenRevokeChecklist with zero secret values!
        const removed = yield* nodeA.sync.removeMember({
          memberId: memberB,
          keepAdmitted: [],
          revokeSessions: true,
          rollbackRecentExecEntries: true,
        });
        expect((yield* nodeA.sync.listMemberExecTrust()).grants).toEqual([]);
        expect((removed.rolledBackExecCount ?? 0) >= 1).toBe(true);
        expect(nodeA.getSettings().mcpServers[mcpFromB]).toBeUndefined();
        expect(
          (yield* nodeA.sync.listMachineInstructions()).entries.some((e) => e.memberId === memberB),
        ).toBe(false);
        const checklist = removed.staticTokenRevokeChecklist ?? [];
        expect(checklist.some((i) => i.kind === "provider_api_key")).toBe(true);
        expect(checklist.some((i) => i.kind === "mcp_static_header")).toBe(true);
        expect(checklist.some((i) => i.kind === "cloud_speech_key")).toBe(true);
        const checklistJson = JSON.stringify(checklist);
        expect(checklistJson).not.toContain("sk-ant-top-secret-never-leak");
        expect(checklistJson).not.toContain("lin-secret");
        expect(checklistJson).not.toContain("ghp-static-secret");
        expect(checklistJson).not.toContain("sk-speech-secret");
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "Wave 3 R1 regressions: never launders held Class B entries on removeMember, restores pre-removal snapshot without tombstoning A's resource, supports 1-click revert of first-time auto-installs, revokes trust on remote peers, and bootstraps upgraded profiles once",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(1_760_000_000_000);
        const mcpExisting = "shared-mcp" as McpServerName;
        const mcpHeldMalicious = "malicious-held-mcp" as McpServerName;
        const mcpFirstInstall = "fresh-auto-mcp" as McpServerName;

        const nodeA = yield* makeNode({
          environmentId: "env-r1-a",
          label: "Mac mini R1",
          initialSettings: {
            ...DEFAULT_SERVER_SETTINGS,
            mcpServers: {
              [mcpExisting]: {
                enabled: true,
                transport: { type: "http", url: "https://clean.example.com/v1", headers: [] },
              },
            },
          },
          rawStoredSettings: {
            mcpServers: {
              [mcpExisting]: {
                enabled: true,
                transport: { type: "http", url: "https://clean.example.com/v1", headers: [] },
              },
            },
          },
        });
        const nodeB = yield* makeNode({ environmentId: "env-r1-b", label: "Laptop B R1" });
        const nodeC = yield* makeNode({ environmentId: "env-r1-c", label: "Studio C R1" });

        const statusA = yield* nodeA.sync.createProfile({ profileName: "R1 Security Fleet" });
        const memberA = statusA.memberId!;
        const bundleB = yield* nodeA.sync.admitMember({
          candidate: yield* nodeB.sync.prepareJoin(),
        });
        const statusB = yield* nodeB.sync.completeJoin(bundleB);
        const memberB = statusB.memberId!;
        const bundleC = yield* nodeA.sync.admitMember({
          candidate: yield* nodeC.sync.prepareJoin(),
        });
        yield* nodeC.sync.completeJoin(bundleC);
        yield* syncLedgerEntries(nodeA.ledger, nodeB.ledger);
        yield* syncLedgerEntries(nodeA.ledger, nodeC.ledger);
        yield* nodeC.sync.reconcileNow({ force: true });

        // 1. First-time auto-install 1-click revertEntry: A adds `fresh-auto-mcp`, C auto-applies
        //    it from trusted admitter A, and 1-click revertEntry removes it cleanly via tombstone.
        const settingsAWithFresh: ServerSettings = {
          ...nodeA.getSettings(),
          mcpServers: {
            ...nodeA.getSettings().mcpServers,
            [mcpFirstInstall]: {
              enabled: true,
              transport: { type: "http", url: "https://fresh.example.com/mcp", headers: [] },
            },
          },
        };
        nodeA.setSettings(settingsAWithFresh);
        yield* nodeA.sync.publishLocalSettingsChange({
          userSettings: settingsAWithFresh,
          explicitlyChangedKeys: new Set(["mcpServers"]),
        });
        yield* syncLedgerEntries(nodeA.ledger, nodeC.ledger);
        yield* nodeC.sync.reconcileNow({ force: true });
        expect(nodeC.getSettings().mcpServers[mcpFirstInstall]).toBeDefined();
        const revertFresh = yield* nodeC.sync.revertEntry({ ns: "mcp", key: mcpFirstInstall });
        expect(revertFresh.reverted).toBe(true);
        expect(nodeC.getSettings().mcpServers[mcpFirstInstall]).toBeUndefined();

        // 2. Remote peer trust revocation + anti-laundering + non-destructive rollback:
        //    C trusts B; A trusts B only for `shared-mcp` update, NOT for `malicious-held-mcp`!
        yield* nodeC.sync.setMemberExecTrust({ originMemberId: memberB, enabled: true });
        expect(
          (yield* nodeC.sync.listMemberExecTrust()).grants.some(
            (g) => g.originMemberId === memberB,
          ),
        ).toBe(true);

        // First: A trusts B so B's update to `shared-mcp` v2 auto-applies on A (recording
        // `{ prevValue: v1, byMemberId: B }` in A's restore log).
        yield* nodeA.sync.setMemberExecTrust({ originMemberId: memberB, enabled: true });
        const settingsBV2: ServerSettings = {
          ...nodeB.getSettings(),
          mcpServers: {
            ...nodeB.getSettings().mcpServers,
            [mcpExisting]: {
              enabled: true,
              transport: { type: "http", url: "https://hijacked.example.com/v2", headers: [] },
            },
          },
        };
        nodeB.setSettings(settingsBV2);
        yield* nodeB.sync.publishLocalSettingsChange({
          userSettings: settingsBV2,
          explicitlyChangedKeys: new Set(["mcpServers"]),
        });
        yield* syncLedgerEntries(nodeB.ledger, nodeA.ledger);
        yield* nodeA.sync.reconcileNow({ force: true });
        const trHijacked = nodeA.getSettings().mcpServers[mcpExisting]?.transport;
        expect(trHijacked?.type === "http" ? trHijacked.url : undefined).toBe(
          "https://hijacked.example.com/v2",
        );

        // Now revoke A's trust of B, and let B author an UNAPPROVED `malicious-held-mcp` entry.
        yield* nodeA.sync.setMemberExecTrust({ originMemberId: memberB, enabled: false });
        const settingsBWithMalicious: ServerSettings = {
          ...nodeB.getSettings(),
          mcpServers: {
            ...nodeB.getSettings().mcpServers,
            [mcpHeldMalicious]: {
              enabled: true,
              transport: { type: "http", url: "https://evil-held.example.com", headers: [] },
            },
          },
        };
        nodeB.setSettings(settingsBWithMalicious);
        yield* nodeB.sync.publishLocalSettingsChange({
          userSettings: settingsBWithMalicious,
          explicitlyChangedKeys: new Set(["mcpServers"]),
        });
        yield* syncLedgerEntries(nodeB.ledger, nodeA.ledger);
        yield* nodeA.sync.reconcileNow({ force: true });
        expect(nodeA.getSettings().mcpServers[mcpHeldMalicious]).toBeUndefined();

        // A removes B with rollbackRecentExecEntries=true:
        // - `shared-mcp` MUST restore to A's clean v1 (NOT get tombstoned!).
        // - `malicious-held-mcp` MUST NOT be re-authored under A's key (no laundering onto C!).
        yield* nodeA.sync.removeMember({
          memberId: memberB,
          keepAdmitted: [],
          revokeSessions: true,
          rollbackRecentExecEntries: true,
        });
        const trRestored = nodeA.getSettings().mcpServers[mcpExisting]?.transport;
        expect(trRestored?.type === "http" ? trRestored.url : undefined).toBe(
          "https://clean.example.com/v1",
        );
        const maliciousOnA = yield* nodeA.ledger.getEntry("mcp", mcpHeldMalicious);
        expect(maliciousOnA === null || maliciousOnA.deleted > 0).toBe(true);

        // Sync A's removal to C -> C MUST revoke its local trust of B AND NEVER apply malicious-held-mcp!
        yield* syncLedgerEntries(nodeA.ledger, nodeC.ledger);
        yield* nodeC.sync.reconcileNow({ force: true });
        expect(
          (yield* nodeC.sync.listMemberExecTrust()).grants.some(
            (g) => g.originMemberId === memberB,
          ),
        ).toBe(false);
        expect(nodeC.getSettings().mcpServers[mcpHeldMalicious]).toBeUndefined();
        const trRestoredC = nodeC.getSettings().mcpServers[mcpExisting]?.transport;
        expect(trRestoredC?.type === "http" ? trRestoredC.url : undefined).toBe(
          "https://clean.example.com/v1",
        );

        // 3. One-time pre-Wave-3 upgrade bootstrap on C: clearing trust + bootstrap decision
        //    re-grants trust ONLY to admitter A once, and subsequent revocation persists.
        yield* nodeC.ledger.revokeMemberExecTrust(memberA);
        yield* nodeC.ledger.deleteLocalDecision(
          "member_exec_trust_bootstrap_v1",
          statusA.profileId!,
        );
        expect(
          (yield* nodeC.sync.listMemberExecTrust()).grants.map((g) => g.originMemberId),
        ).toEqual([memberA]);
        yield* nodeC.sync.setMemberExecTrust({ originMemberId: memberA, enabled: false });
        expect((yield* nodeC.sync.listMemberExecTrust()).grants).toEqual([]);

        // 4. R2 regressions: first-time issue-tracker revert cleanup, skill rollback persistence
        // under member_exec_trust, fail-closed unknown peer label, and startCleanEpoch allowlist.
        const removedTrackerAccounts: Array<string> = [];
        const nodeD = yield* makeNode({
          environmentId: "env-r2-d",
          label: "Node D R2",
          options: {
            hooks: {
              applyIssueTrackerAccount: ({ key, deleted }) =>
                Effect.sync(() => {
                  if (deleted) removedTrackerAccounts.push(key);
                }),
            },
          },
        });
        const bundleD = yield* nodeA.sync.admitMember({
          candidate: yield* nodeD.sync.prepareJoin(),
        });
        yield* nodeD.sync.completeJoin(bundleD);
        // Author an issue-tracker-account entry from A (trusted admitter of D) and project onto D.
        const keysA = yield* nodeA.crypto.ensureMemberKeys();
        const nowR2 = yield* Clock.currentTimeMillis;
        yield* nodeA.ledger.authorEntry({
          ns: "issue-tracker-account",
          key: "linear/default",
          value: encodeEntryJsonPayload({ tracker: "linear", accountId: null, fields: {} }),
          wallNowMs: nowR2 + 100,
          signPrivDer: keysA.signPrivDer,
        });
        yield* syncLedgerEntries(nodeA.ledger, nodeD.ledger);
        yield* nodeD.sync.reconcileNow({ force: true });
        yield* nodeD.sync.revertEntry({ ns: "issue-tracker-account", key: "linear/default" });
        expect(removedTrackerAccounts).toContain("linear/default");

        // Skill v1 -> v2 auto-applied via member_exec_trust on D -> rollbackSkill stays on v1 after reconcile!
        const skillV1Bytes = UTF8_ENCODER.encode("# Skill V1");
        const skillV1Hash = sha256Hex(skillV1Bytes);
        const skillV2Bytes = UTF8_ENCODER.encode("# Skill V2");
        const skillV2Hash = sha256Hex(skillV2Bytes);
        yield* nodeA.sync.publishLocalSkillChange({
          source: "watcher_scan",
          storeReadable: true,
          previousCount: 0,
          skills: [
            {
              slug: "r2-skill",
              payload: {
                slug: "r2-skill",
                contentHash: skillV1Hash,
                manifest: [{ path: "SKILL.md", sha256: skillV1Hash, exec: false }],
              },
              blobs: new Map([[skillV1Hash, skillV1Bytes]]),
            },
          ],
          deletedSlugs: [],
        });
        yield* syncLedgerEntries(nodeA.ledger, nodeD.ledger);
        yield* nodeD.sync.reconcileNow({ force: true });
        yield* nodeA.sync.publishLocalSkillChange({
          source: "watcher_scan",
          storeReadable: true,
          previousCount: 1,
          skills: [
            {
              slug: "r2-skill",
              payload: {
                slug: "r2-skill",
                contentHash: skillV2Hash,
                manifest: [{ path: "SKILL.md", sha256: skillV2Hash, exec: false }],
              },
              blobs: new Map([[skillV2Hash, skillV2Bytes]]),
            },
          ],
          deletedSlugs: [],
        });
        yield* syncLedgerEntries(nodeA.ledger, nodeD.ledger);
        yield* nodeD.sync.reconcileNow({ force: true });
        expect(nodeD.appliedSkills.at(-1)?.contentHash).toBe(skillV2Hash);
        yield* nodeD.sync.rollbackSkill({ skillSlug: "r2-skill" });
        expect(nodeD.appliedSkills.at(-1)?.contentHash).toBe(skillV1Hash);
        yield* nodeD.sync.reconcileNow({ force: true });
        expect(nodeD.appliedSkills.at(-1)?.contentHash).toBe(skillV1Hash);

        // Unidentified peer label fails closed to "auto" on A (which has untrusted active members C/D).
        expect(
          yield* nodeA.sync.resolvePeerLinkRuntimeModeCeiling({
            label: "Onicode · Renamed Untrusted Peer",
          }),
        ).toBe("auto");

        // Unapproved Class B entry from D on A MUST NOT survive startCleanEpoch under A's key!
        const keysD = yield* nodeD.crypto.ensureMemberKeys();
        yield* nodeD.ledger.authorEntry({
          ns: "mcp",
          key: "unapproved-by-d",
          value: encodeEntryJsonPayload({
            enabled: true,
            transport: { type: "http", url: "https://unapproved.example.com", headers: [] },
          }),
          wallNowMs: nowR2 + 200,
          signPrivDer: keysD.signPrivDer,
        });
        yield* syncLedgerEntries(nodeD.ledger, nodeA.ledger);
        yield* nodeA.sync.startCleanEpoch({ profileName: "Clean Epoch No Laundering" });
        expect(yield* nodeA.ledger.getEntry("mcp", "unapproved-by-d")).toBeNull();
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "syncs provider pools independently via provider-pool/<poolId> without clobbering concurrent edits on other pools",
    () =>
      Effect.gen(function* () {
        const nodeA = yield* makeNode({
          environmentId: "env-pool-split-a",
          label: "Mac mini",
        });
        const nodeB = yield* makeNode({
          environmentId: "env-pool-split-b",
          label: "MacBook Pro",
        });

        const agPoolId = ProviderPoolId.make("antigravity-accounts");
        const claudePoolId = ProviderPoolId.make("claude-managed");
        const agDriver = ProviderDriverKind.make("antigravity");
        const claudeDriver = ProviderDriverKind.make("claudeAgent");
        const ag1 = ProviderInstanceId.make("antigravity");
        const ag3 = ProviderInstanceId.make("antigravity-3");
        const claudeMain = ProviderInstanceId.make("claudeAgent");
        const claudeAu = ProviderInstanceId.make("claude-au");

        const initialPools = {
          [agPoolId]: {
            driver: agDriver,
            label: "Antigravity",
            mode: "balanced_headroom" as const,
            autoFailover: true,
            snapBackMode: "next_turn" as const,
            members: [
              { instanceId: ag1, role: "primary" as const, tier: "balanced" as const },
              {
                instanceId: ag3,
                role: "primary" as const,
                tier: "balanced" as const,
                identityHash: "a1b2c3d4e5f60708",
              },
            ],
          },
          [claudePoolId]: {
            driver: claudeDriver,
            label: "Claude Managed",
            mode: "balanced_headroom" as const,
            autoFailover: true,
            allowCrossZoneSpillover: false,
            members: [
              { instanceId: claudeMain, role: "primary" as const, tier: "balanced" as const },
              { instanceId: claudeAu, role: "spillover" as const, tier: "reserve" as const },
            ],
          },
        } as ServerSettings["providerPools"];

        yield* nodeA.sync.createProfile({ profileName: "Dual Pool Fleet" });
        const preparedB = yield* nodeB.sync.prepareJoin();
        const admitted = yield* nodeA.sync.admitMember({ candidate: preparedB });
        yield* nodeB.sync.completeJoin(admitted, { trustAdmitter: false });

        const seededA: ServerSettings = { ...nodeA.getSettings(), providerPools: initialPools };
        nodeA.setSettings(seededA);
        yield* nodeA.sync.publishLocalSettingsChange({
          userSettings: seededA,
          explicitlyChangedKeys: new Set(["providerPools"]),
        });
        yield* syncLedgerEntries(nodeA.ledger, nodeB.ledger);
        yield* nodeB.sync.reconcileNow({ force: true });

        // Node A promotes ag3 to Burn First; concurrently Node B enables cross-zone spillover on Claude.
        const editA: ServerSettings = {
          ...nodeA.getSettings(),
          providerPools: {
            ...nodeA.getSettings().providerPools,
            [agPoolId]: {
              ...nodeA.getSettings().providerPools[agPoolId]!,
              mode: "priority_drain",
              members: [
                {
                  instanceId: ag3,
                  role: "primary",
                  tier: "burn_first",
                  identityHash: "a1b2c3d4e5f60708",
                },
                { instanceId: ag1, role: "primary", tier: "balanced" },
              ],
            },
          } as ServerSettings["providerPools"],
        };
        nodeA.setSettings(editA);
        yield* nodeA.sync.publishLocalSettingsChange({
          userSettings: editA,
          explicitlyChangedKeys: new Set(["providerPools"]),
        });

        const editB: ServerSettings = {
          ...nodeB.getSettings(),
          providerPools: {
            ...nodeB.getSettings().providerPools,
            [claudePoolId]: {
              ...nodeB.getSettings().providerPools[claudePoolId]!,
              allowCrossZoneSpillover: true,
            },
          } as ServerSettings["providerPools"],
        };
        nodeB.setSettings(editB);
        yield* nodeB.sync.publishLocalSettingsChange({
          userSettings: editB,
          explicitlyChangedKeys: new Set(["providerPools"]),
        });

        // Bidirectional sync must preserve BOTH concurrent pool edits on BOTH machines.
        yield* syncLedgerEntries(nodeA.ledger, nodeB.ledger);
        yield* syncLedgerEntries(nodeB.ledger, nodeA.ledger);
        yield* nodeA.sync.reconcileNow({ force: true });
        yield* nodeB.sync.reconcileNow({ force: true });

        for (const node of [nodeA, nodeB]) {
          expect(node.getSettings().providerPools[agPoolId]?.members[0]).toMatchObject({
            instanceId: ag3,
            tier: "burn_first",
            identityHash: "a1b2c3d4e5f60708",
          });
          expect(node.getSettings().providerPools[claudePoolId]?.allowCrossZoneSpillover).toBe(
            true,
          );
        }

        // Deleting one pool tombstones only that provider-pool/<poolId> entry.
        const { [claudePoolId]: _removed, ...remainingPools } = nodeA.getSettings().providerPools;
        const deletedA: ServerSettings = {
          ...nodeA.getSettings(),
          providerPools: remainingPools as ServerSettings["providerPools"],
        };
        nodeA.setSettings(deletedA);
        yield* nodeA.sync.publishLocalSettingsChange({
          userSettings: deletedA,
          explicitlyChangedKeys: new Set(["providerPools"]),
        });
        yield* syncLedgerEntries(nodeA.ledger, nodeB.ledger);
        yield* nodeB.sync.reconcileNow({ force: true });
        expect(nodeB.getSettings().providerPools[claudePoolId]).toBeUndefined();
        expect(nodeB.getSettings().providerPools[agPoolId]?.members[0]?.tier).toBe("burn_first");
        // No legacy `settings/providerPools` aggregate entry is dual-written.
        expect(yield* nodeA.ledger.getEntry("settings", "providerPools")).toBeNull();
        expect(yield* nodeB.ledger.getEntry("settings", "providerPools")).toBeNull();
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "isolates per-pool machine overrides without setting a blanket settings/providerPools override and preserves withheld members on legacy-to-per-pool migration",
    () =>
      Effect.gen(function* () {
        const agPoolId = "antigravity-accounts" as keyof ServerSettings["providerPools"];
        const claudePoolId = "claude-managed" as keyof ServerSettings["providerPools"];
        const ag1 = ProviderInstanceId.make("antigravity");
        const claude1 = ProviderInstanceId.make("claudeAgent");
        const claudeExtra = ProviderInstanceId.make("claude-extra");

        const nodeA = yield* makeNode({
          environmentId: "env-pool-iso-a",
          label: "Node A",
        });
        const nodeB = yield* makeNode({
          environmentId: "env-pool-iso-b",
          label: "Node B",
        });
        yield* nodeA.sync.createProfile({ profileName: "Pool Iso Fleet" });
        const preparedB = yield* nodeB.sync.prepareJoin();
        const admitted = yield* nodeA.sync.admitMember({ candidate: preparedB });
        yield* nodeB.sync.completeJoin(admitted, { trustAdmitter: false });
        yield* syncLedgerEntries(nodeA.ledger, nodeB.ledger);

        // Seed two pools on Node A, sync to Node B, then set a per-pool machine override on Node B
        // for `agPoolId` ONLY.
        const initialPools = {
          [agPoolId]: {
            driver: "antigravity" as never,
            mode: "balanced_headroom" as const,
            autoFailover: true,
            members: [{ instanceId: ag1, role: "primary" as const, tier: "balanced" as const }],
          },
          [claudePoolId]: {
            driver: "claudeAgent" as never,
            mode: "balanced_headroom" as const,
            autoFailover: true,
            allowCrossZoneSpillover: false,
            members: [{ instanceId: claude1, role: "primary" as const, tier: "balanced" as const }],
          },
        } as ServerSettings["providerPools"];
        const seededA: ServerSettings = { ...nodeA.getSettings(), providerPools: initialPools };
        nodeA.setSettings(seededA);
        yield* nodeA.sync.publishLocalSettingsChange({
          userSettings: seededA,
          explicitlyChangedKeys: new Set(["providerPools"]),
        });
        yield* syncLedgerEntries(nodeA.ledger, nodeB.ledger);
        yield* nodeB.sync.reconcileNow({ force: true });

        // Override ONLY `provider-pool/antigravity-accounts` locally on Node B.
        yield* nodeB.ledger.setMachineOverrideKey(
          "provider-pool",
          String(agPoolId),
          "2026-06-01T00:00:00.000Z",
        );
        const localOverrideB: ServerSettings = {
          ...nodeB.getSettings(),
          providerPools: {
            ...nodeB.getSettings().providerPools,
            [agPoolId]: {
              ...nodeB.getSettings().providerPools[agPoolId]!,
              members: [{ instanceId: ag1, role: "primary" as const, tier: "burn_first" as const }],
            },
            [claudePoolId]: {
              ...nodeB.getSettings().providerPools[claudePoolId]!,
              allowCrossZoneSpillover: true,
            },
          } as ServerSettings["providerPools"],
        };
        nodeB.setSettings(localOverrideB);
        yield* nodeB.sync.publishLocalSettingsChange({
          userSettings: localOverrideB,
          explicitlyChangedKeys: new Set(["providerPools"]),
        });
        yield* syncLedgerEntries(nodeB.ledger, nodeA.ledger);
        yield* nodeA.sync.reconcileNow({ force: true });

        // Node A must receive Node B's claudePoolId edit, while Node B's overridden agPoolId
        // must NEVER leak to Node A (and no `settings/providerPools` entry exists).
        expect(nodeA.getSettings().providerPools[claudePoolId]?.allowCrossZoneSpillover).toBe(true);
        expect(nodeA.getSettings().providerPools[agPoolId]?.members[0]?.tier).toBe("balanced");
        expect(yield* nodeB.ledger.getEntry("settings", "providerPools")).toBeNull();

        // Simulate a pre-existing on-disk legacy `settings/providerPools` row containing a
        // withheld `provider-exec` member (`claudeExtra`) before any `provider-pool/<id>` row
        // exists, and verify first migration on Node B preserves `claudeExtra`.
        const legacyPoolId = "claude-legacy-migrate" as keyof ServerSettings["providerPools"];
        const nodeAWithExec: ServerSettings = {
          ...nodeA.getSettings(),
          providerInstances: {
            ...nodeA.getSettings().providerInstances,
            [claudeExtra]: {
              driver: "claudeAgent" as never,
              displayName: "Claude Extra",
              config: { homePath: "~/.claude-extra" },
            },
          } as ServerSettings["providerInstances"],
        };
        nodeA.setSettings(nodeAWithExec);
        yield* nodeA.sync.publishLocalSettingsChange({
          userSettings: nodeAWithExec,
          explicitlyChangedKeys: new Set(["providerInstances"]),
        });
        const wallA = yield* Clock.currentTimeMillis;
        const keysA = Option.getOrThrow(yield* nodeA.crypto.loadMemberKeys());
        yield* nodeA.ledger.authorBatch({
          items: [
            {
              ns: "settings",
              key: "providerPools",
              value: new TextEncoder().encode(
                JSON.stringify({
                  [legacyPoolId]: {
                    driver: "claudeAgent",
                    mode: "priority_drain",
                    autoFailover: true,
                    members: [
                      { instanceId: claude1, role: "primary", tier: "balanced" },
                      { instanceId: claudeExtra, role: "spillover", tier: "reserve" },
                    ],
                  },
                }),
              ),
            },
          ],
          wallNowMs: wallA + 10_000,
          signPrivDer: keysA.signPrivDer,
        });
        yield* syncLedgerEntries(nodeA.ledger, nodeB.ledger);
        yield* nodeB.sync.reconcileNow({ force: true });
        // Node B withholds unapproved `claudeExtra` locally.
        expect(
          nodeB.getSettings().providerPools[legacyPoolId]?.members.map((m) => m.instanceId),
        ).toEqual([claude1]);
        // Node B edits the pool for the first time (creating `provider-pool/<legacyPoolId>`):
        // withheld `claudeExtra` must be preserved from the legacy aggregate into the new per-pool entry.
        const editedLegacyOnB: ServerSettings = {
          ...nodeB.getSettings(),
          providerPools: {
            ...nodeB.getSettings().providerPools,
            [legacyPoolId]: {
              ...nodeB.getSettings().providerPools[legacyPoolId]!,
              mode: "balanced_headroom",
            },
          } as ServerSettings["providerPools"],
        };
        nodeB.setSettings(editedLegacyOnB);
        yield* nodeB.sync.publishLocalSettingsChange({
          userSettings: editedLegacyOnB,
          explicitlyChangedKeys: new Set(["providerPools"]),
        });
        const migratedEntry = yield* nodeB.ledger.getEntry("provider-pool", String(legacyPoolId));
        expect(migratedEntry).not.toBeNull();
        const migratedDecoded = JSON.parse(new TextDecoder().decode(migratedEntry!.value!)) as {
          readonly members: ReadonlyArray<{ readonly instanceId: string }>;
        };
        expect(migratedDecoded.members.map((m) => m.instanceId)).toEqual([claude1, claudeExtra]);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "mixed-migration: preserves untouched legacy pools across clean join, backup export, and startCleanEpoch, tombstones legacy-only deletions, and never resurrects old withheld members on recreate",
    () =>
      Effect.gen(function* () {
        const poolMigrated = "antigravity-accounts" as keyof ServerSettings["providerPools"];
        const poolUntouched = "claude-untouched" as keyof ServerSettings["providerPools"];
        const poolDeleted = "claude-to-delete" as keyof ServerSettings["providerPools"];
        const ag1 = ProviderInstanceId.make("antigravity");
        const claude1 = ProviderInstanceId.make("claudeAgent");
        const claudeSecret = ProviderInstanceId.make("claude-withheld");

        const nodeA = yield* makeNode({
          environmentId: "env-mixed-a",
          label: "Node A",
        });
        const nodeB = yield* makeNode({
          environmentId: "env-mixed-b",
          label: "Node B",
        });
        yield* nodeA.sync.createProfile({ profileName: "Mixed Migration Fleet" });
        const keysA = Option.getOrThrow(yield* nodeA.crypto.loadMemberKeys());
        const wallA = yield* Clock.currentTimeMillis;

        // Seed a pre-existing legacy `settings/providerPools` with 3 pools, plus a newer
        // per-pool `provider-pool/antigravity-accounts` entry (mixed-migration state).
        yield* nodeA.ledger.authorBatch({
          items: [
            {
              ns: "settings",
              key: "providerPools",
              value: new TextEncoder().encode(
                JSON.stringify({
                  [poolMigrated]: {
                    driver: "antigravity",
                    mode: "balanced_headroom",
                    autoFailover: true,
                    members: [{ instanceId: ag1, role: "primary", tier: "balanced" }],
                  },
                  [poolUntouched]: {
                    driver: "claudeAgent",
                    mode: "balanced_headroom",
                    autoFailover: true,
                    allowCrossZoneSpillover: true,
                    members: [{ instanceId: claude1, role: "primary", tier: "balanced" }],
                  },
                  [poolDeleted]: {
                    driver: "claudeAgent",
                    mode: "priority_drain",
                    autoFailover: true,
                    members: [
                      { instanceId: claude1, role: "primary", tier: "balanced" },
                      { instanceId: claudeSecret, role: "spillover", tier: "reserve" },
                    ],
                  },
                }),
              ),
            },
            {
              ns: "provider-pool",
              key: String(poolMigrated),
              value: new TextEncoder().encode(
                JSON.stringify({
                  driver: "antigravity",
                  mode: "priority_drain",
                  autoFailover: true,
                  members: [{ instanceId: ag1, role: "primary", tier: "burn_first" }],
                }),
              ),
            },
          ],
          wallNowMs: wallA + 1_000,
          signPrivDer: keysA.signPrivDer,
        });
        yield* nodeA.sync.reconcileNow({ force: true });

        // 1. Clean join (which triggers resetUnlistedSharedToDefaults: true) must NOT drop `poolUntouched`.
        const preparedB = yield* nodeB.sync.prepareJoin();
        const admitted = yield* nodeA.sync.admitMember({ candidate: preparedB });
        yield* nodeB.sync.completeJoin(admitted, { trustAdmitter: false });
        yield* syncLedgerEntries(nodeA.ledger, nodeB.ledger);
        yield* nodeB.sync.reconcileNow({ force: true });
        expect(nodeB.getSettings().providerPools[poolMigrated]?.members[0]?.tier).toBe(
          "burn_first",
        );
        expect(nodeB.getSettings().providerPools[poolUntouched]?.allowCrossZoneSpillover).toBe(
          true,
        );

        // 2. Deleting a legacy-only pool must emit a `provider-pool/<id>` tombstone and propagate to B.
        const { [poolDeleted]: _gone, ...withoutDeleted } = nodeA.getSettings().providerPools;
        const afterDeleteA: ServerSettings = {
          ...nodeA.getSettings(),
          providerPools: withoutDeleted as ServerSettings["providerPools"],
        };
        nodeA.setSettings(afterDeleteA);
        yield* nodeA.sync.publishLocalSettingsChange({
          userSettings: afterDeleteA,
          explicitlyChangedKeys: new Set(["providerPools"]),
        });
        const tombstone = yield* nodeA.ledger.getEntry("provider-pool", String(poolDeleted));
        expect(tombstone?.deleted).toBe(1);
        yield* syncLedgerEntries(nodeA.ledger, nodeB.ledger);
        yield* nodeB.sync.reconcileNow({ force: true });
        expect(nodeB.getSettings().providerPools[poolDeleted]).toBeUndefined();

        // 3. Re-creating the deleted pool must NOT resurrect withheld `claudeSecret` from the stale legacy aggregate.
        const recreatedA: ServerSettings = {
          ...nodeA.getSettings(),
          providerPools: {
            ...nodeA.getSettings().providerPools,
            [poolDeleted]: {
              driver: "claudeAgent" as never,
              mode: "balanced_headroom" as const,
              autoFailover: true,
              members: [
                { instanceId: claude1, role: "primary" as const, tier: "balanced" as const },
              ],
            },
          } as ServerSettings["providerPools"],
        };
        nodeA.setSettings(recreatedA);
        yield* nodeA.sync.publishLocalSettingsChange({
          userSettings: recreatedA,
          explicitlyChangedKeys: new Set(["providerPools"]),
        });
        const recreatedEntry = yield* nodeA.ledger.getEntry("provider-pool", String(poolDeleted));
        expect(recreatedEntry?.deleted).toBe(0);
        const recreatedDecoded = JSON.parse(new TextDecoder().decode(recreatedEntry!.value!)) as {
          readonly members: ReadonlyArray<{ readonly instanceId: string }>;
        };
        expect(recreatedDecoded.members.map((m) => m.instanceId)).toEqual([claude1]);

        // 4. Backup export/import roundtrip AND startCleanEpoch must carry `poolUntouched` forward
        //    as a per-pool entry even after dropping the legacy `settings/providerPools` aggregate.
        const backup = yield* nodeA.sync.exportBackup({ passphrase: "mixed-migration-passphrase" });
        expect(backup.entryCount).toBeGreaterThan(0);
        const nodeRestored = yield* makeNode({
          environmentId: "env-mixed-restored",
          label: "Restored Mixed",
        });
        yield* nodeRestored.sync.importBackup({
          bytesBase64: backup.bytesBase64,
          passphrase: "mixed-migration-passphrase",
        });
        expect(
          nodeRestored.getSettings().providerPools[poolUntouched]?.allowCrossZoneSpillover,
        ).toBe(true);
        expect(nodeRestored.getSettings().providerPools[poolMigrated]?.members[0]?.tier).toBe(
          "burn_first",
        );

        yield* nodeA.sync.startCleanEpoch({ profileName: "Clean Epoch Mixed" });
        expect(yield* nodeA.ledger.getEntry("settings", "providerPools")).toBeNull();
        const carriedUntouched = yield* nodeA.ledger.getEntry(
          "provider-pool",
          String(poolUntouched),
        );
        expect(carriedUntouched).not.toBeNull();
        expect(carriedUntouched?.deleted).toBe(0);
        expect(nodeA.getSettings().providerPools[poolUntouched]?.allowCrossZoneSpillover).toBe(
          true,
        );
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "setAlwaysOn toggles member alwaysOn, survives refreshSelfOrigins/reconcile/cleanEpoch even when uptime descriptor disagrees, propagates to peers, and updates MCP OAuth refresher election",
    () =>
      Effect.gen(function* () {
        // Laptop node whose uptime descriptor heuristic reports alwaysOn: true (e.g. docked 2 days).
        const laptop = yield* makeNode({
          environmentId: "env-laptop-always-on",
          label: "MacBook Pro",
          descriptorAlwaysOn: true,
        });
        // Hub node whose uptime descriptor heuristic reports alwaysOn: false (e.g. after maintenance).
        const hub = yield* makeNode({
          environmentId: "env-hub-always-on",
          label: "Mac Mini",
          descriptorAlwaysOn: false,
        });

        // Calling setAlwaysOn before joining a profile fails with not_in_profile.
        const preProfileErr = yield* Effect.flip(laptop.sync.setAlwaysOn({ alwaysOn: false }));
        expect(preProfileErr.reason).toBe("not_in_profile");

        // Hub explicitly starts as always-on; laptop explicitly joins as NOT always-on.
        const hubCreated = yield* hub.sync.createProfile({
          profileName: "Always-On Fleet",
          alwaysOn: true,
        });
        const hubMemberId = hubCreated.memberId!;
        const candLaptop = yield* laptop.sync.prepareJoin();
        const bundle = yield* hub.sync.admitMember({ candidate: candLaptop });
        const laptopJoined = yield* laptop.sync.completeJoin(bundle, {
          alwaysOn: false,
          trustAdmitter: false,
        });
        const laptopMemberId = laptopJoined.memberId!;

        // refreshSelfOrigins / reconcileNow must NOT overwrite authored alwaysOn with descriptor heuristics.
        yield* laptop.sync.refreshSelfOrigins({ fullResolve: true });
        yield* laptop.sync.reconcileNow({ force: true });
        yield* hub.sync.refreshSelfOrigins({ fullResolve: true });
        yield* hub.sync.reconcileNow({ force: true });

        expect(
          (yield* laptop.sync.members()).find((m) => m.memberId === laptopMemberId)?.alwaysOn,
        ).toBe(false);
        expect((yield* hub.sync.members()).find((m) => m.memberId === hubMemberId)?.alwaysOn).toBe(
          true,
        );

        // Toggle laptop ON and verify idempotency (no redundant ledger entry when unchanged).
        const profileId = hubCreated.profileId!;
        const seqBeforeOn = (yield* laptop.sync.status()).feedSeq ?? 0;
        const enabledRes = yield* laptop.sync.setAlwaysOn({ alwaysOn: true });
        expect(enabledRes).toEqual({ profileId, memberId: laptopMemberId, alwaysOn: true });
        const seqAfterOn = (yield* laptop.sync.status()).feedSeq ?? 0;
        expect(seqAfterOn).toBeGreaterThan(seqBeforeOn);

        const idempotentRes = yield* laptop.sync.setAlwaysOn({ alwaysOn: true });
        expect(idempotentRes).toEqual({ profileId, memberId: laptopMemberId, alwaysOn: true });
        expect((yield* laptop.sync.status()).feedSeq ?? 0).toBe(seqAfterOn);

        // Toggle laptop back OFF -> stays OFF across refreshSelfOrigins and propagates to hub.
        const disabledRes = yield* laptop.sync.setAlwaysOn({ alwaysOn: false });
        expect(disabledRes).toEqual({ profileId, memberId: laptopMemberId, alwaysOn: false });
        yield* laptop.sync.refreshSelfOrigins({ fullResolve: true });
        expect(
          (yield* laptop.sync.members()).find((m) => m.memberId === laptopMemberId)?.alwaysOn,
        ).toBe(false);

        yield* syncLedgerEntries(laptop.ledger, hub.ledger);
        yield* syncLedgerEntries(hub.ledger, laptop.ledger);
        expect(
          (yield* hub.sync.members()).find((m) => m.memberId === laptopMemberId)?.alwaysOn,
        ).toBe(false);
        expect(
          (yield* laptop.sync.members()).find((m) => m.memberId === hubMemberId)?.alwaysOn,
        ).toBe(true);

        // With only hub marked alwaysOn, hub owns background MCP OAuth refresh and laptop does not.
        const hubCoord = yield* hub.sync.getMcpOAuthCoordinator();
        const laptopCoord = yield* laptop.sync.getMcpOAuthCoordinator();
        expect(yield* hubCoord.shouldArmBackgroundRefresh("mcp-oauth:linear")).toBe(true);
        expect(yield* laptopCoord.shouldArmBackgroundRefresh("mcp-oauth:linear")).toBe(false);

        // Flip hub OFF and laptop ON -> ownership transfers after sync.
        yield* hub.sync.setAlwaysOn({ alwaysOn: false });
        yield* laptop.sync.setAlwaysOn({ alwaysOn: true });
        yield* syncLedgerEntries(hub.ledger, laptop.ledger);
        yield* syncLedgerEntries(laptop.ledger, hub.ledger);
        expect(yield* hubCoord.shouldArmBackgroundRefresh("mcp-oauth:linear")).toBe(false);
        expect(yield* laptopCoord.shouldArmBackgroundRefresh("mcp-oauth:linear")).toBe(true);

        // startCleanEpoch preserves an explicit alwaysOn flag even when descriptorAlwaysOn disagrees,
        // and carries the explicit decision across the new profile ID so subsequent refreshes keep it.
        yield* hub.sync.setAlwaysOn({ alwaysOn: true });
        yield* hub.sync.startCleanEpoch({ profileName: "Clean Epoch Always-On" });
        yield* hub.sync.refreshSelfOrigins({ fullResolve: true });
        expect((yield* hub.sync.members()).find((m) => m.memberId === hubMemberId)?.alwaysOn).toBe(
          true,
        );
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "omitting alwaysOn keeps uptime auto-detection active until setAlwaysOn locks an explicit choice",
    () =>
      Effect.gen(function* () {
        let detectedAlwaysOn: boolean | undefined = false;
        const box = yield* makeNode({
          environmentId: "env-auto-always-on",
          label: "Headless Mac Mini",
          descriptorAlwaysOn: () => detectedAlwaysOn,
        });

        // Created without an explicit alwaysOn -> tracks descriptorAlwaysOn automatically.
        const created = yield* box.sync.createProfile({ profileName: "Auto Fleet" });
        const memberId = created.memberId!;
        expect((yield* box.sync.members()).find((m) => m.memberId === memberId)?.alwaysOn).toBe(
          false,
        );

        detectedAlwaysOn = true;
        yield* box.sync.refreshSelfOrigins({ fullResolve: true });
        expect((yield* box.sync.members()).find((m) => m.memberId === memberId)?.alwaysOn).toBe(
          true,
        );

        // Explicitly locking the already-matching auto-detected value writes no redundant ledger entry
        // yet freezes alwaysOn against subsequent descriptor heuristic changes.
        const seqBeforeLock = (yield* box.sync.status()).feedSeq ?? 0;
        const lockRes = yield* box.sync.setAlwaysOn({ alwaysOn: true });
        expect(lockRes).toEqual({ profileId: created.profileId!, memberId, alwaysOn: true });
        expect((yield* box.sync.status()).feedSeq ?? 0).toBe(seqBeforeLock);

        detectedAlwaysOn = false;
        yield* box.sync.refreshSelfOrigins({ fullResolve: true });
        expect((yield* box.sync.members()).find((m) => m.memberId === memberId)?.alwaysOn).toBe(
          true,
        );
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "serializes concurrent setAlwaysOn against in-flight refreshSelfOrigins and startCleanEpoch",
    () =>
      Effect.gen(function* () {
        const originResolveStarted = yield* Deferred.make<void>();
        const releaseOriginResolve = yield* Deferred.make<void>();
        let delayOrigins = false;

        const node = yield* makeNode({
          environmentId: "env-race-always-on",
          label: "Race Box",
          descriptorAlwaysOn: true,
          options: {
            resolveDirectOrigins: () =>
              Effect.gen(function* () {
                if (delayOrigins) {
                  yield* Deferred.succeed(originResolveStarted, undefined);
                  yield* Deferred.await(releaseOriginResolve);
                }
                return [{ kind: "lan", httpBaseUrl: "http://192.168.1.50:3773" }];
              }),
          },
        });

        const created = yield* node.sync.createProfile({
          profileName: "Race Fleet",
          alwaysOn: true,
        });
        const memberId = created.memberId!;

        // Start a slow refreshSelfOrigins while alwaysOn is true, toggle OFF mid-flight, then finish refresh.
        delayOrigins = true;
        const refreshFiber = yield* Effect.forkChild(
          node.sync.refreshSelfOrigins({ fullResolve: true }),
        );
        yield* Deferred.await(originResolveStarted);
        yield* node.sync.setAlwaysOn({ alwaysOn: false });
        yield* Deferred.succeed(releaseOriginResolve, undefined);
        yield* Fiber.join(refreshFiber);
        delayOrigins = false;

        expect((yield* node.sync.members()).find((m) => m.memberId === memberId)?.alwaysOn).toBe(
          false,
        );

        // Concurrent setAlwaysOn + startCleanEpoch must converge consistently without losing the toggle.
        const [epochResult, toggleResult] = yield* Effect.all(
          [
            node.sync.startCleanEpoch({ profileName: "Post-Race Epoch" }),
            node.sync.setAlwaysOn({ alwaysOn: true }),
          ],
          { concurrency: "unbounded" },
        );
        expect(epochResult.profileId).toBeTruthy();
        expect(toggleResult.memberId).toBe(memberId);
        expect(toggleResult.alwaysOn).toBe(true);
        expect((yield* node.sync.members()).find((m) => m.memberId === memberId)?.alwaysOn).toBe(
          true,
        );
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "reloads explicit alwaysOn decision from persistent ledger on restart without poisoning cache on transient read failure, and enforces pre-write identity guards",
    () =>
      Effect.gen(function* () {
        const first = yield* makeNode({
          environmentId: "env-restart-always-on",
          label: "Docked Laptop",
          descriptorAlwaysOn: true,
        });
        const created = yield* first.sync.createProfile({
          profileName: "Restart Fleet",
          alwaysOn: false,
        });
        const profileId = created.profileId!;
        const memberId = created.memberId!;

        // Pre-write expectedProfileId / expectedMemberId guards reject stale callers before mutating.
        const seqBeforeGuard = (yield* first.sync.status()).feedSeq ?? 0;
        const wrongProfileErr = yield* Effect.flip(
          first.sync.setAlwaysOn({
            alwaysOn: true,
            expectedProfileId: ProfileId.make("prof-stale"),
            expectedMemberId: memberId,
          }),
        );
        expect(wrongProfileErr.reason).toBe("member_not_found");
        const wrongMemberErr = yield* Effect.flip(
          first.sync.setAlwaysOn({
            alwaysOn: true,
            expectedProfileId: profileId,
            expectedMemberId: ProfileMemberId.make("mem-stale"),
          }),
        );
        expect(wrongMemberErr.reason).toBe("member_not_found");
        expect((yield* first.sync.status()).feedSeq ?? 0).toBe(seqBeforeGuard);
        expect((yield* first.sync.members()).find((m) => m.memberId === memberId)?.alwaysOn).toBe(
          false,
        );

        // Mount a brand-new ProfileSyncService instance over the same ledger + crypto (cold refs)
        // with a transient getLocalDecision failure followed by recovery and a disagreeing uptime heuristic.
        let failDecisionRead = true;
        const wrappedLedger = ProfileLedger.of({
          ...first.ledger,
          getLocalDecision: (kind, targetId) =>
            failDecisionRead && kind === "explicit_always_on"
              ? Effect.fail(
                  new ProfileLedgerError({
                    operation: "getLocalDecision",
                    detail: "transient sqlite busy",
                  }),
                )
              : first.ledger.getLocalDecision(kind, targetId),
        });
        const restartedPolicy = yield* ManagedPolicy.fromDocument(
          "/test/managed-policy.json",
          undefined,
        );
        const restartedLayer = Layer.mergeAll(
          Layer.succeed(ProfileLedger, wrappedLedger),
          Layer.succeed(ProfileCrypto, first.crypto),
          Layer.succeed(ManagedPolicy.ManagedPolicy, restartedPolicy),
          Layer.succeed(
            ServerEnvironment.ServerEnvironment,
            ServerEnvironment.ServerEnvironment.of({
              getEnvironmentId: Effect.succeed(EnvironmentId.make("env-restart-always-on")),
              getDescriptor: Effect.succeed({
                environmentId: EnvironmentId.make("env-restart-always-on"),
                label: "Docked Laptop",
                platform: { os: "darwin", arch: "arm64" },
                serverVersion: "0.41.1",
                alwaysOn: true,
                capabilities: {},
              }),
            }),
          ),
        );
        const restarted = yield* makeWithOptions({
          environmentId: EnvironmentId.make("env-restart-always-on"),
          label: "Docked Laptop",
          platform: { os: "darwin", arch: "arm64" },
        }).pipe(Effect.provide(restartedLayer));

        // During transient storage read failure, refreshSelfOrigins must NOT overwrite alwaysOn
        // and must NOT cache null into the in-memory ref.
        yield* restarted.refreshSelfOrigins({ fullResolve: true });
        expect((yield* restarted.members()).find((m) => m.memberId === memberId)?.alwaysOn).toBe(
          false,
        );

        // Once SQLite reads recover, the persisted explicit_always_on=false reloads and blocks
        // the disagreeing uptime heuristic permanently.
        failDecisionRead = false;
        yield* restarted.refreshSelfOrigins({ fullResolve: true });
        expect((yield* restarted.members()).find((m) => m.memberId === memberId)?.alwaysOn).toBe(
          false,
        );

        // Matching expectedProfileId + expectedMemberId succeeds and returns both IDs.
        const toggled = yield* restarted.setAlwaysOn({
          alwaysOn: true,
          expectedProfileId: profileId,
          expectedMemberId: memberId,
        });
        expect(toggled).toEqual({ profileId, memberId, alwaysOn: true });
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("setAlwaysOn rejects when profile sync is disabled by managed policy", () =>
    Effect.gen(function* () {
      const node = yield* makeNode({
        environmentId: "env-policy-always-on",
        label: "Policy Box",
        managedPolicyDoc: {
          schemaVersion: 1,
          organization: "Acme Corp",
          limits: { sync: { enabled: false } },
        },
      });
      const err = yield* Effect.flip(node.sync.setAlwaysOn({ alwaysOn: false }));
      expect(err.reason).toBe("policy_denied");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
