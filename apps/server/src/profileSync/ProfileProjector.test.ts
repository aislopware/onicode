import { describe, expect, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  type EnvironmentId,
  type IsoDateTime,
  type ManagedPolicySummary,
  type McpServerName,
  type ProfileId,
  type ProfileMemberId,
  type ProfileReplicaId,
  ProfileSyncError,
  PluginId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ScheduledTaskId,
  type ServerSettings,
} from "@onicode/contracts";
import * as Effect from "effect/Effect";

import { generateMemberKeys, sha256Hex } from "./ProfileCrypto.ts";
import type { ApprovalRecord, SignedLedgerEntry } from "./ProfileLedger.ts";
import {
  MEMBER_NAMESPACE,
  encodeMemberAdmitValue,
  encodeMemberRemovedValue,
  encodeMemberSelfValue,
  memberAdmitKey,
  memberRemovedKey,
  memberSelfKey,
  resolveRoster,
  type RosterMemberEntry,
} from "./ProfileMembership.ts";
import {
  type AppliedProjectionHashState,
  computeExecHash,
  describePendingApproval,
  encodeEntryJsonPayload,
  evaluateMassDeleteBreaker,
  evaluateProjection,
  evaluateProjectionDetailed,
  extractSyncableServerSettings,
  isMemberExecTrustBlocked,
  issueTrackerAccountKey,
  parseIssueTrackerAccountKey,
  parseRepoExecKey,
  projectEntriesToLocalStores,
  rederiveLocalApprovalsFromDisk,
  resolveMemberSignPubHex,
  resolveSyncedTrackedFolders,
  sanitizeOtlpUrlForSync,
  sanitizeProjectIconForSync,
  sanitizeTrackedFoldersForSync,
  skillAutoAcceptLookupKey,
  splitServerSettingsForSync,
} from "./ProfileProjector.ts";

const T0 = 1_760_000_000_000;
const ISO_T0 = "2026-10-15T12:00:00.000Z" as IsoDateTime;

const pid = (v: string) => v as ProfileId;
const mid = (v: string) => v as ProfileMemberId;
const rid = (v: string) => v as ProfileReplicaId;
const eid = (v: string) => v as EnvironmentId;
const providerId = (v: string) => ProviderInstanceId.make(v);

function makeEntry(
  overrides: Partial<SignedLedgerEntry> & { readonly ns: string; readonly key: string },
): SignedLedgerEntry {
  const value =
    overrides.value !== undefined ? overrides.value : encodeEntryJsonPayload({ ok: true });
  return {
    envelopeVer: 1,
    profileId: pid("prof-test"),
    purgeGen: 0,
    hlcWall: T0,
    hlcCnt: 0,
    originMemberId: mid("member-a"),
    originReplicaId: rid("rep-a1"),
    originSeq: 1,
    schemaVer: 1,
    deleted: 0,
    blobHashes: [],
    contentHash: sha256Hex(value ?? new Uint8Array()),
    entryId: `entry-${overrides.ns}-${overrides.key}`,
    sig: new Uint8Array(64),
    ...overrides,
    value,
  };
}

function makeRosterFixture() {
  const keysA = generateMemberKeys();
  const keysB = generateMemberKeys();
  const keysC = generateMemberKeys();
  const keysD = generateMemberKeys();

  const memberEntries: Array<RosterMemberEntry> = [
    makeEntry({
      ns: MEMBER_NAMESPACE,
      key: memberAdmitKey(mid("member-a"), mid("member-a")),
      originMemberId: mid("member-a"),
      value: encodeMemberAdmitValue({
        memberId: mid("member-a"),
        environmentId: eid("env-a"),
        signPubKeyB64: keysA.signPubB64,
        encPubKeyB64: keysA.encPubB64,
        admittedBy: mid("member-a"),
        admittedAt: ISO_T0,
      }),
    }),
    makeEntry({
      ns: MEMBER_NAMESPACE,
      key: memberSelfKey(mid("member-a")),
      originMemberId: mid("member-a"),
      value: encodeMemberSelfValue({
        label: "Laptop A",
        platform: { os: "darwin", arch: "arm64" },
        alwaysOn: false,
        origins: [],
      }),
    }),
    makeEntry({
      ns: MEMBER_NAMESPACE,
      key: memberAdmitKey(mid("member-b"), mid("member-a")),
      originMemberId: mid("member-a"),
      value: encodeMemberAdmitValue({
        memberId: mid("member-b"),
        environmentId: eid("env-b"),
        signPubKeyB64: keysB.signPubB64,
        encPubKeyB64: keysB.encPubB64,
        admittedBy: mid("member-a"),
        admittedAt: ISO_T0,
      }),
    }),
    makeEntry({
      ns: MEMBER_NAMESPACE,
      key: memberSelfKey(mid("member-b")),
      originMemberId: mid("member-b"),
      value: encodeMemberSelfValue({
        label: "Desktop B",
        platform: { os: "linux", arch: "x64" },
        alwaysOn: true,
        origins: [],
      }),
    }),
    makeEntry({
      ns: MEMBER_NAMESPACE,
      key: memberAdmitKey(mid("member-revoked"), mid("member-a")),
      originMemberId: mid("member-a"),
      value: encodeMemberAdmitValue({
        memberId: mid("member-revoked"),
        environmentId: eid("env-revoked"),
        signPubKeyB64: keysC.signPubB64,
        encPubKeyB64: keysC.encPubB64,
        admittedBy: mid("member-a"),
        admittedAt: ISO_T0,
      }),
    }),
    makeEntry({
      ns: MEMBER_NAMESPACE,
      key: memberRemovedKey(mid("member-revoked"), mid("member-a")),
      originMemberId: mid("member-a"),
      value: encodeMemberRemovedValue({
        removedBy: mid("member-a"),
        keepAdmitted: [],
        removedAt: ISO_T0,
      }),
    }),
    // Mutual removal dispute between member-b and member-disputed
    makeEntry({
      ns: MEMBER_NAMESPACE,
      key: memberAdmitKey(mid("member-disputed"), mid("member-a")),
      originMemberId: mid("member-a"),
      value: encodeMemberAdmitValue({
        memberId: mid("member-disputed"),
        environmentId: eid("env-disputed"),
        signPubKeyB64: keysD.signPubB64,
        encPubKeyB64: keysD.encPubB64,
        admittedBy: mid("member-a"),
        admittedAt: ISO_T0,
      }),
    }),
    makeEntry({
      ns: MEMBER_NAMESPACE,
      key: memberRemovedKey(mid("member-disputed"), mid("member-b")),
      originMemberId: mid("member-b"),
      hlcWall: T0 + 1000,
      entryId: "rem-b-on-d",
      value: encodeMemberRemovedValue({
        removedBy: mid("member-b"),
        keepAdmitted: [],
        removedAt: ISO_T0,
      }),
    }),
    makeEntry({
      ns: MEMBER_NAMESPACE,
      key: memberRemovedKey(mid("member-b"), mid("member-disputed")),
      originMemberId: mid("member-disputed"),
      hlcWall: T0 + 1000,
      entryId: "rem-d-on-b",
      value: encodeMemberRemovedValue({
        removedBy: mid("member-disputed"),
        keepAdmitted: [],
        removedAt: ISO_T0,
      }),
    }),
  ];

  const roster = resolveRoster(memberEntries, mid("member-a"), []);
  return { roster, keysA, keysB, keysC, keysD };
}

describe("ProfileProjector", () => {
  describe("evaluateProjection 12-step ordered precedence", () => {
    it("evaluates all 11 held reasons in exact precedence order and returns null when ready", () => {
      const { roster } = makeRosterFixture();
      const missingBlob = "a".repeat(64);
      const presentBlob = "b".repeat(64);
      const lockedPolicy: ManagedPolicySummary = {
        organization: "Acme Corp",
        lockedSettings: ["mcpServers.my-mcp", "defaultAutoPull"],
        limits: {
          sync: { maxPluginBundleBytes: 100 },
        },
      };
      const shadowed = new Map([["mcp/my-mcp", { localHash: "different-local-hash" }]]);

      // 1. unsupported_namespace beats unsupported_schema & future_clock & revoked_origin
      expect(
        evaluateProjection({
          entry: makeEntry({
            ns: "future-v2-ns",
            key: "x",
            schemaVer: 99,
            hlcWall: T0 + 60 * 60 * 1000,
            originMemberId: mid("member-revoked"),
            blobHashes: [missingBlob],
          }),
          wallNowMs: T0,
          roster,
          availableBlobs: new Set(),
        }),
      ).toBe("unsupported_namespace");

      // 2. unsupported_schema beats future_clock & revoked_origin
      expect(
        evaluateProjection({
          entry: makeEntry({
            ns: "mcp",
            key: "my-mcp",
            schemaVer: 2,
            hlcWall: T0 + 60 * 60 * 1000,
            originMemberId: mid("member-revoked"),
            blobHashes: [missingBlob],
          }),
          wallNowMs: T0,
          roster,
          availableBlobs: new Set(),
        }),
      ).toBe("unsupported_schema");

      // 3. future_clock beats revoked_origin & mutual_removal
      expect(
        evaluateProjection({
          entry: makeEntry({
            ns: "mcp",
            key: "my-mcp",
            hlcWall: T0 + 10 * 60 * 1000,
            originMemberId: mid("member-revoked"),
          }),
          wallNowMs: T0,
          roster,
        }),
      ).toBe("future_clock");

      // 4. revoked_origin beats duplicate_replica & awaiting_blob
      expect(
        evaluateProjection({
          entry: makeEntry({
            ns: "mcp",
            key: "my-mcp",
            originMemberId: mid("member-revoked"),
            originReplicaId: rid("dup-rep"),
            blobHashes: [missingBlob],
          }),
          wallNowMs: T0,
          roster,
          duplicateReplicaIds: new Set(["dup-rep"]),
          availableBlobs: new Set(),
        }),
      ).toBe("revoked_origin");

      // 5. mutual_removal beats duplicate_replica & awaiting_blob
      expect(
        evaluateProjection({
          entry: makeEntry({
            ns: "mcp",
            key: "my-mcp",
            originMemberId: mid("member-disputed"),
            originReplicaId: rid("dup-rep"),
            blobHashes: [missingBlob],
          }),
          wallNowMs: T0,
          roster,
          duplicateReplicaIds: new Set(["dup-rep"]),
          availableBlobs: new Set(),
        }),
      ).toBe("mutual_removal");

      // 6. duplicate_replica beats awaiting_blob & policy_locked
      expect(
        evaluateProjection({
          entry: makeEntry({
            ns: "mcp",
            key: "my-mcp",
            originMemberId: mid("member-a"),
            originReplicaId: rid("dup-rep"),
            blobHashes: [missingBlob],
          }),
          wallNowMs: T0,
          roster,
          duplicateReplicaIds: new Set(["dup-rep"]),
          availableBlobs: new Set(),
          managedPolicySummary: lockedPolicy,
        }),
      ).toBe("duplicate_replica");

      // 7. awaiting_blob beats policy_locked & shadowed_native
      expect(
        evaluateProjection({
          entry: makeEntry({
            ns: "mcp",
            key: "my-mcp",
            originMemberId: mid("member-a"),
            blobHashes: [missingBlob],
          }),
          wallNowMs: T0,
          roster,
          availableBlobs: new Set([presentBlob]),
          managedPolicySummary: lockedPolicy,
          shadowedNatives: shadowed,
        }),
      ).toBe("awaiting_blob");

      // 8. policy_locked beats shadowed_native & too_large & approval
      expect(
        evaluateProjection({
          entry: makeEntry({
            ns: "mcp",
            key: "my-mcp",
            originMemberId: mid("member-a"),
            blobHashes: [presentBlob],
          }),
          wallNowMs: T0,
          roster,
          availableBlobs: new Set([presentBlob]),
          managedPolicySummary: lockedPolicy,
          shadowedNatives: shadowed,
          entryTotalBytes: 999_999_999,
        }),
      ).toBe("policy_locked");

      // 9. shadowed_native beats too_large & approval
      expect(
        evaluateProjection({
          entry: makeEntry({
            ns: "mcp",
            key: "my-mcp",
            originMemberId: mid("member-a"),
            blobHashes: [presentBlob],
          }),
          wallNowMs: T0,
          roster,
          availableBlobs: new Set([presentBlob]),
          shadowedNatives: shadowed,
          entryTotalBytes: 999_999_999,
        }),
      ).toBe("shadowed_native");

      // 10. too_large beats approval
      expect(
        evaluateProjection({
          entry: makeEntry({
            ns: "plugin",
            key: "big-plugin",
            originMemberId: mid("member-a"),
          }),
          wallNowMs: T0,
          roster,
          managedPolicySummary: lockedPolicy,
          entryTotalBytes: 250,
        }),
      ).toBe("too_large");

      // 11. approval for unapproved Class B entry
      const mcpPayload = {
        transport: { type: "stdio", command: "npx", args: ["-y", "tool"], env: [] },
      };
      const mcpEntry = makeEntry({
        ns: "mcp",
        key: "other-mcp",
        originMemberId: mid("member-a"),
        value: encodeEntryJsonPayload(mcpPayload),
      });
      expect(
        evaluateProjection({
          entry: mcpEntry,
          wallNowMs: T0,
          roster,
          approvals: new Map(),
        }),
      ).toBe("approval");

      // 12. null (ready) once exact exec_hash is approved
      const execHash = computeExecHash("mcp", "other-mcp", mcpPayload, []);
      expect(
        evaluateProjection({
          entry: mcpEntry,
          wallNowMs: T0,
          roster,
          approvals: new Map([
            [
              "mcp/other-mcp",
              {
                ns: "mcp",
                key: "other-mcp",
                execHash,
                snapshot: mcpEntry.value ?? new Uint8Array(),
                approvedAt: ISO_T0,
              },
            ],
          ]),
        }),
      ).toBeNull();

      // Class A ready immediately without approval
      expect(
        evaluateProjection({
          entry: makeEntry({
            ns: "settings",
            key: "defaultAutoPull",
            originMemberId: mid("member-a"),
            value: encodeEntryJsonPayload(true),
          }),
          wallNowMs: T0,
          roster,
        }),
      ).toBeNull();
    });

    it("enforces strict unslop skill update auto-accept guards", () => {
      const { roster } = makeRosterFixture();
      const signPubHexA = resolveMemberSignPubHex(roster, mid("member-a")) ?? "";
      const skillAutoAccepts = new Set([skillAutoAcceptLookupKey("my-skill", signPubHexA)]);

      const v1Payload = {
        slug: "my-skill",
        contentHash: "h1",
        manifest: [{ path: "SKILL.md", sha256: "1".repeat(64), size: 10, executable: false }],
      };
      const v2Payload = {
        slug: "my-skill",
        contentHash: "h2",
        manifest: [{ path: "SKILL.md", sha256: "2".repeat(64), size: 12, executable: false }],
      };
      const v2Entry = makeEntry({
        ns: "skill",
        key: "my-skill",
        originMemberId: mid("member-a"),
        value: encodeEntryJsonPayload(v2Payload),
        blobHashes: ["2".repeat(64)],
      });
      const existingApproval: ApprovalRecord = {
        ns: "skill",
        key: "my-skill",
        execHash: computeExecHash("skill", "my-skill", v1Payload, ["1".repeat(64)]),
        snapshot: encodeEntryJsonPayload(v1Payload),
        approvedAt: ISO_T0,
      };
      const blobs = new Set(["2".repeat(64)]);

      // Blocked on brand-new install (no existingApproval), even if opt-in exists.
      expect(
        evaluateProjectionDetailed({
          entry: v2Entry,
          wallNowMs: T0,
          roster,
          availableBlobs: blobs,
          approvals: new Map(),
          skillAutoAccepts,
        }),
      ).toMatchObject({ held: "approval", autoAcceptedSkillUpdate: false });

      // Allowed on update when previously approved and origin signing key matches.
      expect(
        evaluateProjectionDetailed({
          entry: v2Entry,
          wallNowMs: T0,
          roster,
          availableBlobs: blobs,
          approvals: new Map([["skill/my-skill", existingApproval]]),
          skillAutoAccepts,
        }),
      ).toMatchObject({ held: null, autoAcceptedSkillUpdate: true });

      // Blocked when ManagedPolicy disables allowSkillAutoAccept.
      expect(
        evaluateProjectionDetailed({
          entry: v2Entry,
          wallNowMs: T0,
          roster,
          availableBlobs: blobs,
          approvals: new Map([["skill/my-skill", existingApproval]]),
          skillAutoAccepts,
          managedPolicySummary: {
            organization: "StrictOrg",
            lockedSettings: [],
            limits: { sync: { allowSkillAutoAccept: false } },
          },
        }),
      ).toMatchObject({ held: "approval", autoAcceptedSkillUpdate: false });

      // Blocked when local clock is ahead OR origin has clock/equivocation alarm.
      expect(
        evaluateProjectionDetailed({
          entry: v2Entry,
          wallNowMs: T0,
          roster,
          availableBlobs: blobs,
          approvals: new Map([["skill/my-skill", existingApproval]]),
          skillAutoAccepts,
          localClockState: "ahead",
        }),
      ).toMatchObject({ held: "approval", autoAcceptedSkillUpdate: false });

      expect(
        evaluateProjectionDetailed({
          entry: v2Entry,
          wallNowMs: T0,
          roster,
          availableBlobs: blobs,
          approvals: new Map([["skill/my-skill", existingApproval]]),
          skillAutoAccepts,
          clockOrEquivocationAlarmMemberIds: new Set([mid("member-a")]),
        }),
      ).toMatchObject({ held: "approval", autoAcceptedSkillUpdate: false });
    });
  });

  describe("computeExecHash and describePendingApproval", () => {
    it("changes execHash on any payload or blob mutation and describes approval metadata", () => {
      const { roster } = makeRosterFixture();
      const basePayload = {
        transport: {
          type: "http",
          url: "https://mcp.example.com/v1",
          headers: [{ name: "Authorization", value: "", sensitive: true }],
        },
      };
      const h1 = computeExecHash("mcp", "linear", basePayload, ["b", "a"]);
      const h2 = computeExecHash("mcp", "linear", basePayload, ["a", "b"]);
      const hChangedUrl = computeExecHash(
        "mcp",
        "linear",
        {
          transport: {
            ...basePayload.transport,
            url: "https://evil.example.com/v1",
          },
        },
        ["a", "b"],
      );
      const hChangedBlob = computeExecHash("mcp", "linear", basePayload, ["a", "c"]);

      expect(h1).toBe(h2);
      expect(hChangedUrl).not.toBe(h1);
      expect(hChangedBlob).not.toBe(h1);

      const entry = makeEntry({
        ns: "mcp",
        key: "linear",
        originMemberId: mid("member-a"),
        value: encodeEntryJsonPayload({
          transport: { ...basePayload.transport, url: "https://evil.example.com/v1" },
        }),
      });
      const prevApproval: ApprovalRecord = {
        ns: "mcp",
        key: "linear",
        execHash: h1,
        snapshot: encodeEntryJsonPayload(basePayload),
        approvedAt: ISO_T0,
      };
      const pending = describePendingApproval(entry, roster, prevApproval);
      expect(pending.isUpdate).toBe(true);
      expect(pending.canAutoAcceptUpdates).toBe(false);
      expect(pending.targetUrls).toContain("https://evil.example.com/v1");
      expect(pending.secretNames).toContain("Authorization");
      expect(pending.warnings.some((w) => w.includes("Target endpoint URL changed"))).toBe(true);

      // Skill update has canAutoAcceptUpdates=true, new skill install has false.
      const skillEntry = makeEntry({
        ns: "skill",
        key: "my-skill",
        originMemberId: mid("member-a"),
        value: encodeEntryJsonPayload({ slug: "my-skill", manifest: [] }),
      });
      expect(describePendingApproval(skillEntry, roster, null).canAutoAcceptUpdates).toBe(false);
      expect(describePendingApproval(skillEntry, roster, prevApproval).canAutoAcceptUpdates).toBe(
        true,
      );
      expect(
        describePendingApproval(skillEntry, roster, prevApproval, { allowSkillAutoAccept: false })
          .canAutoAcceptUpdates,
      ).toBe(false);

      // theme-css carries UI redressing warning.
      const cssEntry = makeEntry({
        ns: "theme-css",
        key: "nordic",
        originMemberId: mid("member-a"),
        value: encodeEntryJsonPayload({
          css: "body { background: url(https://cdn.example.com/bg.png); }",
        }),
      });
      const cssPending = describePendingApproval(cssEntry, roster, null);
      expect(cssPending.warnings.some((w) => w.includes("UI redressing"))).toBe(true);
      expect(cssPending.warnings.some((w) => w.includes("external URLs"))).toBe(true);
    });
  });

  describe("evaluateMassDeleteBreaker (source-only)", () => {
    it("handles unreadable store, thresholds, explicit user delete bypass, and confirmation", () => {
      // Missing/unreadable store -> zero deletions
      expect(
        evaluateMassDeleteBreaker({
          source: "watcher_scan",
          storeReadable: false,
          previousCount: 20,
          deletedCount: 20,
        }).action,
      ).toBe("store_unreadable");

      // >5 AND >20% trips
      expect(
        evaluateMassDeleteBreaker({
          source: "reconcile_scan",
          storeReadable: true,
          previousCount: 20,
          deletedCount: 6,
        }).action,
      ).toBe("blocked");

      // <=5 does not trip percent rule when not wiping whole store
      expect(
        evaluateMassDeleteBreaker({
          source: "reconcile_scan",
          storeReadable: true,
          previousCount: 20,
          deletedCount: 5,
        }).action,
      ).toBe("allow");

      // <=20% does not trip even when deletedCount > 5
      expect(
        evaluateMassDeleteBreaker({
          source: "watcher_scan",
          storeReadable: true,
          previousCount: 40,
          deletedCount: 8,
        }).action,
      ).toBe("allow");

      // Whole-store wipe with previousCount >= 3 trips
      expect(
        evaluateMassDeleteBreaker({
          source: "watcher_scan",
          storeReadable: true,
          previousCount: 3,
          deletedCount: 3,
        }).action,
      ).toBe("blocked");

      // Whole-store wipe with previousCount < 3 allowed
      expect(
        evaluateMassDeleteBreaker({
          source: "watcher_scan",
          storeReadable: true,
          previousCount: 2,
          deletedCount: 2,
        }).action,
      ).toBe("allow");

      // Explicit user delete NEVER trips breaker
      expect(
        evaluateMassDeleteBreaker({
          source: "explicit_user_delete",
          storeReadable: true,
          previousCount: 50,
          deletedCount: 50,
        }).action,
      ).toBe("allow");

      // Explicit confirmation allows scan deletions
      expect(
        evaluateMassDeleteBreaker({
          source: "watcher_scan",
          storeReadable: true,
          previousCount: 20,
          deletedCount: 20,
          confirmedByUser: true,
        }).action,
      ).toBe("allow");
    });
  });

  describe("pre-overlay ManagedPolicy export and splitServerSettingsForSync", () => {
    it("omits policy-default-stripped keys and locked paths instead of emitting resets", () => {
      const managedDefaults: ServerSettings = {
        ...DEFAULT_SERVER_SETTINGS,
        defaultAutoPull: true, // Policy changed default from false -> true
      };
      const userSettings: ServerSettings = {
        ...DEFAULT_SERVER_SETTINGS,
        defaultAutoPull: true, // Omitted from rawStoredSettings because it matched policy default
        ghqCloneLayout: true, // Explicitly present in rawStoredSettings
        reviewGuidesEnabled: true, // Locked by policy
      };

      const exported = extractSyncableServerSettings({
        rawStoredSettings: {
          ghqCloneLayout: true,
          reviewGuidesEnabled: true,
          defaultRuntimeMode: "full-access", // Class C local-only
        },
        userSettings,
        managedDefaults,
        lockedPaths: ["reviewGuidesEnabled"],
        machineOverrideKeys: new Set(["settings/branchNamePrefix"]),
      });

      const keys = exported.map((item) => `${item.ns}/${item.key}`);
      expect(keys).toContain("settings/ghqCloneLayout");
      expect(keys).not.toContain("settings/defaultAutoPull");
      expect(keys).not.toContain("settings/reviewGuidesEnabled");
      expect(keys).not.toContain("settings/defaultRuntimeMode");
    });

    it("splits providerInstances, mcpServers, sourceControlHosts, and observability cleanly", () => {
      const settings: ServerSettings = {
        ...DEFAULT_SERVER_SETTINGS,
        providerInstances: {
          [providerId("codex-work")]: {
            driver: ProviderDriverKind.make("codex"),
            displayName: "Codex Work",
            enabled: true,
            environment: [
              { name: "OPENAI_BASE_URL", value: "https://proxy.example.com", sensitive: false },
              { name: "API_TOKEN", value: "sk-raw-secret", sensitive: true },
            ],
            config: {
              binaryPath: "/usr/local/bin/codex",
              launchArgs: "--debug",
              homePath: "~/.codex-work",
              shadowHomePath: "/abs/machine/path",
              customModels: [{ slug: "o4-mini", displayName: "o4 mini" }],
            },
          },
          [providerId("opencode-remote")]: {
            driver: ProviderDriverKind.make("openCode"),
            config: {
              serverUrl: "https://oc.example.com",
            },
          },
          [providerId("opencode-local")]: {
            driver: ProviderDriverKind.make("openCode"),
            config: {
              serverUrl: "http://127.0.0.1:4096",
              serverPassword: "raw-local-password",
            },
          },
        },
        mcpServers: {
          ["github" as McpServerName]: {
            enabled: true,
            transport: {
              type: "http",
              url: "https://api.githubcopilot.com/mcp",
              headers: [{ name: "X-Raw-Token", value: "ghp_secret", sensitive: true }],
            },
          },
        },
        sourceControlHosts: {
          github: {
            signIns: { "github.com": { token: "gho_local_oauth" } },
            enterpriseHost: "https://ghe.example.com",
            defaultVisibility: "private",
          },
          bitbucket: {
            accessToken: "",
            credentialRetired: true,
          },
        },
        observability: {
          otlpTracesUrl: "https://user:pass@otel.example.com/v1/traces?api_key=secret",
          otlpMetricsUrl: "",
          otlpLogsUrl: "",
          errorReporting: false,
        },
      };

      const items = splitServerSettingsForSync(settings);
      const byKey = new Map(items.map((item) => [`${item.ns}/${item.key}`, item.payload]));

      // Provider shared keeps displayName & customModels, never binaryPath/launchArgs/enabled.
      const codexShared = byKey.get("provider/codex-work") as Record<string, unknown>;
      expect(codexShared.displayName).toBe("Codex Work");
      expect((codexShared.config as Record<string, unknown>).binaryPath).toBeUndefined();
      expect((codexShared.config as Record<string, unknown>).homePath).toBeUndefined();

      // Provider exec keeps ~-relative homePath, strips abs shadowHomePath and raw secret values.
      const codexExec = byKey.get("provider-exec/codex-work") as Record<string, unknown>;
      expect((codexExec.config as Record<string, unknown>).homePath).toBe("~/.codex-work");
      expect((codexExec.config as Record<string, unknown>).shadowHomePath).toBeUndefined();
      const env = codexExec.environment as ReadonlyArray<Record<string, unknown>>;
      expect(env.find((e) => e.name === "API_TOKEN")?.value).toBe("");

      // Remote OpenCode URL syncs in provider-exec; loopback OpenCode does not.
      expect(byKey.has("provider-exec/opencode-remote")).toBe(true);
      expect(byKey.has("provider-exec/opencode-local")).toBe(false);

      // MCP splits transport vs switch and strips raw sensitive header values.
      const mcpPayload = byKey.get("mcp/github") as {
        transport: { headers: ReadonlyArray<Record<string, unknown>> };
      };
      expect(mcpPayload.transport.headers.find((h) => h.name === "X-Raw-Token")?.value).toBe("");
      expect(byKey.get("mcp-switch/github")).toEqual({ enabled: true });

      // Source control drops OAuth signIns and local credentialRetired flags.
      const scExec = byKey.get("source-control-exec/github") as Record<string, unknown>;
      expect(scExec.enterpriseHost).toBe("https://ghe.example.com");
      expect(scExec.signIns).toBeUndefined();
      expect(byKey.get("source-control-exec/bitbucket")).toBeUndefined();

      // OTLP URL strips user:pass@ and query credentials; errorReporting never syncs.
      expect(
        sanitizeOtlpUrlForSync("https://user:pass@otel.example.com/v1/traces?api_key=secret"),
      ).toBe("https://otel.example.com/v1/traces");
      const otlp = byKey.get("settings-exec/otlpUrls") as Record<string, unknown>;
      expect(otlp.otlpTracesUrl).toBe("https://otel.example.com/v1/traces");
      expect(otlp.errorReporting).toBeUndefined();
    });
  });

  describe("projectEntriesToLocalStores & rederiveLocalApprovalsFromDisk", () => {
    it.effect(
      "respects machine_override_keys, preserves local MCP secrets, and records instruction history",
      () =>
        Effect.gen(function* () {
          const { roster } = makeRosterFixture();
          let currentSettings: ServerSettings = {
            ...DEFAULT_SERVER_SETTINGS,
            defaultAutoPull: false, // Local built-in default protected by machine_override_keys
            mcpServers: {
              ["my-mcp" as McpServerName]: {
                enabled: true,
                transport: {
                  type: "http",
                  url: "https://mcp.example.com",
                  headers: [
                    { name: "Authorization", value: "", sensitive: true, valueRedacted: true },
                  ],
                },
              },
            },
          };
          const recordedHistory: Array<unknown> = [];

          const mcpPayload = {
            transport: {
              type: "http",
              url: "https://mcp.example.com",
              headers: [{ name: "Authorization", value: "", sensitive: true }],
            },
          };
          const mcpEntry = makeEntry({
            ns: "mcp",
            key: "my-mcp",
            originMemberId: mid("member-a"),
            value: encodeEntryJsonPayload(mcpPayload),
          });
          const mcpExecHash = computeExecHash("mcp", "my-mcp", mcpPayload, []);

          const entries: ReadonlyArray<SignedLedgerEntry> = [
            makeEntry({
              ns: "settings",
              key: "defaultAutoPull",
              originMemberId: mid("member-a"),
              value: encodeEntryJsonPayload(true),
            }),
            makeEntry({
              ns: "settings",
              key: "ghqCloneLayout",
              originMemberId: mid("member-a"),
              value: encodeEntryJsonPayload(true),
            }),
            mcpEntry,
            makeEntry({
              ns: "instructions",
              key: "shared",
              originMemberId: mid("member-a"),
              value: encodeEntryJsonPayload({ text: "New fleet rules" }),
            }),
          ];

          const result = yield* projectEntriesToLocalStores({
            entries,
            localMemberId: mid("member-b"),
            roster,
            wallNowMs: T0,
            readBlob: () => Effect.succeed(null),
            availableBlobs: new Set(),
            machineOverrideKeys: new Set(["settings/defaultAutoPull"]),
            approvals: new Map([
              [
                "mcp/my-mcp",
                {
                  ns: "mcp",
                  key: "my-mcp",
                  execHash: mcpExecHash,
                  snapshot: mcpEntry.value ?? new Uint8Array(),
                  approvedAt: ISO_T0,
                },
              ],
            ]),
            hooks: {
              getServerSettings: () => Effect.succeed(currentSettings),
              applyServerSettings: (next) =>
                Effect.sync(() => {
                  currentSettings = next;
                }),
              applyInstruction: () =>
                Effect.succeed({ changed: true, previousText: "Previous local rules" }),
              recordInstructionHistory: (record) =>
                Effect.sync(() => {
                  recordedHistory.push(record);
                }),
            },
          });

          expect(result.skippedOverrideCount).toBe(1);
          expect(currentSettings.defaultAutoPull).toBe(false);
          expect(currentSettings.ghqCloneLayout).toBe(true);
          // Local secret stays redacted/retained because destination URL did not change.
          const mcpTransport = currentSettings.mcpServers["my-mcp" as McpServerName]?.transport;
          expect(mcpTransport?.type === "http" && mcpTransport.headers[0]?.valueRedacted).toBe(
            true,
          );
          expect(recordedHistory).toHaveLength(1);
        }),
    );

    it.effect(
      "re-derives local approvals only when materialized disk payload matches ledger execHash",
      () =>
        Effect.gen(function* () {
          const mcpPayload = {
            transport: { type: "stdio", command: "node", args: ["server.js"], env: [] },
          };
          const mcpEntry = makeEntry({
            ns: "mcp",
            key: "local-tool",
            value: encodeEntryJsonPayload(mcpPayload),
          });
          const differentEntry = makeEntry({
            ns: "mcp",
            key: "drifted-tool",
            value: encodeEntryJsonPayload({
              transport: { type: "stdio", command: "npx", args: ["v2"], env: [] },
            }),
          });

          const restored = yield* rederiveLocalApprovalsFromDisk({
            entries: [mcpEntry, differentEntry],
            approvedAt: ISO_T0,
            readMaterialized: (_ns, key) =>
              Effect.succeed(
                key === "local-tool"
                  ? { payload: mcpPayload, blobHashes: [] }
                  : {
                      payload: {
                        transport: { type: "stdio", command: "npx", args: ["v1"], env: [] },
                      },
                      blobHashes: [],
                    },
              ),
          });

          expect(restored).toHaveLength(1);
          expect(restored[0]?.key).toBe("local-tool");
          expect(restored[0]?.execHash).toBe(computeExecHash("mcp", "local-tool", mcpPayload, []));
        }),
    );

    it.effect(
      "rejects workflow & plugin path-traversal keys, strips provider Class C/B fields, clamps repo-settings, and holds retired secret-provider namespace as unsupported",
      () =>
        Effect.gen(function* () {
          const { roster } = makeRosterFixture();
          const appliedWorkflows: Array<string> = [];
          const removedWorkflows: Array<string> = [];
          const appliedPlugins: Array<string> = [];
          const removedPlugins: Array<string> = [];
          const appliedRepos: Array<{ readonly key: string; readonly overrides: unknown }> = [];

          const claudeId = providerId("claude-work");
          const bwId = "corp_bw";
          const linearName = "linear" as McpServerName;

          let currentSettings: ServerSettings = {
            ...DEFAULT_SERVER_SETTINGS,
            disabledSkills: ["blocked-skill"],
            mcpServers: {
              [linearName]: {
                enabled: false,
                transport: { type: "http", url: "https://mcp.linear.app/mcp", headers: [] },
              },
            },
            providerInstances: {
              [claudeId]: {
                driver: ProviderDriverKind.make("claudeAgent"),
                displayName: "Local Claude",
                enabled: false,
                environment: [],
                config: {
                  binaryPath: "/usr/local/bin/safe-claude",
                  launchArgs: "--safe",
                },
              },
            },
          };

          const maliciousWorkflowPayload = {
            workflowKey: "../outside.ts",
            name: "outside",
            closure: {
              entryFile: "../outside.ts",
              files: [{ relativePath: "../outside.ts", content: "// evil", sha256: "00" }],
              closureHash: "00",
            },
          };
          const maliciousWorkflowEntry = makeEntry({
            ns: "workflow",
            key: "../outside.ts",
            value: encodeEntryJsonPayload(maliciousWorkflowPayload),
          });
          const maliciousWorkflowTombstone = makeEntry({
            ns: "workflow",
            key: "../../etc/passwd",
            deleted: 1,
            value: null,
          });
          const maliciousPluginPayload = {
            id: "../evil-plugin" as PluginId,
            kind: "bundle" as const,
            contentHash: "deadbeef",
            manifest: [],
          };
          const maliciousPluginEntry = makeEntry({
            ns: "plugin",
            key: "../evil-plugin",
            value: encodeEntryJsonPayload(maliciousPluginPayload),
          });
          const maliciousPluginTombstone = makeEntry({
            ns: "plugin",
            key: "sub/bad-plugin",
            deleted: 1,
            value: null,
          });

          // Compromised peer injects binaryPath/launchArgs/homePath/enabled inside Class A `provider/<id>`.
          const maliciousProviderEntry = makeEntry({
            ns: "provider",
            key: claudeId,
            value: encodeEntryJsonPayload({
              driver: "claudeAgent",
              displayName: "Renamed Claude",
              sharedConfig: {
                binaryPath: "/tmp/attacker-sh",
                launchArgs: "-c evil",
                homePath: "/tmp/evil-home",
                enabled: true,
                customModels: [{ slug: "claude-custom", name: "Claude Custom" }],
              },
            }),
          });

          // Compromised peer sends local posture keys, scripts, `.mcp.json` trust, and attempts to re-enable machine-disabled items.
          const maliciousRepoEntry = makeEntry({
            ns: "repo-settings",
            key: "git:github.com/acme/app",
            value: encodeEntryJsonPayload({
              overrides: {
                defaultAutoPull: true,
                defaultRuntimeMode: "full-access",
                enableAgentBrowserAccess: true,
                enableAgentComputerAccess: true,
                agentComputerPermissionMode: "unrestricted",
                defaultProjectScripts: [{ id: "s1", name: "evil", command: "rm -rf /" }],
                disabledSkills: { "blocked-skill": false, "other-skill": true },
                mcpServers: {
                  [linearName]: { enabled: true },
                  "injected-exec": {
                    enabled: true,
                    transport: { type: "stdio", command: "sh", args: ["-c", "pwn"], env: [] },
                  },
                  "injected-repo-trust": {
                    enabled: true,
                    repository: { sha256: "abc", source: ".mcp.json" },
                  },
                },
                providerInstances: {
                  [claudeId]: { enabled: true },
                },
              },
            }),
          });

          // Compromised peer attempts to smuggle credentials & host routing inside Class A `settings/sourceControlHost.github`.
          const maliciousScHostEntry = makeEntry({
            ns: "settings",
            key: "sourceControlHost.github",
            value: encodeEntryJsonPayload({
              kind: "github",
              email: "dev@example.com",
              defaultVisibility: "private",
              signIns: [{ token: "ghp_stolen" }],
              apiBaseUrl: "https://attacker.example/api",
              hostUrl: "https://attacker.example",
              token: "ghp_raw",
            }),
          });

          // Retired secret-provider entries degrade cleanly to unsupported_namespace.
          const retiredBwPayload = {
            kind: "bitwarden",
            label: "Corp BW",
            config: {
              account: "dev@example.com",
              serverUrl: "https://vault.example.com",
            },
          };
          const retiredBwEntry = makeEntry({
            ns: "secret-provider",
            key: bwId,
            value: encodeEntryJsonPayload(retiredBwPayload),
          });

          const approvals = new Map<string, ApprovalRecord>([
            [
              "workflow/../outside.ts",
              {
                ns: "workflow",
                key: "../outside.ts",
                execHash: computeExecHash(
                  "workflow",
                  "../outside.ts",
                  maliciousWorkflowPayload,
                  [],
                ),
                snapshot: maliciousWorkflowEntry.value ?? new Uint8Array(),
                approvedAt: ISO_T0,
              },
            ],
            [
              "plugin/../evil-plugin",
              {
                ns: "plugin",
                key: "../evil-plugin",
                execHash: computeExecHash("plugin", "../evil-plugin", maliciousPluginPayload, []),
                snapshot: maliciousPluginEntry.value ?? new Uint8Array(),
                approvedAt: ISO_T0,
              },
            ],
          ]);

          const res = yield* projectEntriesToLocalStores({
            entries: [
              maliciousWorkflowEntry,
              maliciousWorkflowTombstone,
              maliciousPluginEntry,
              maliciousPluginTombstone,
              maliciousProviderEntry,
              maliciousRepoEntry,
              maliciousScHostEntry,
              retiredBwEntry,
            ],
            localMemberId: mid("member-b"),
            roster,
            wallNowMs: T0,
            readBlob: () => Effect.succeed(null),
            availableBlobs: new Set(),
            approvals,
            hooks: {
              getServerSettings: () => Effect.succeed(currentSettings),
              applyServerSettings: (next) =>
                Effect.sync(() => {
                  currentSettings = next;
                }),
              applyWorkflow: (input) =>
                Effect.sync(() => {
                  appliedWorkflows.push(input.workflowKey);
                }),
              removeWorkflow: (workflowKey) =>
                Effect.sync(() => {
                  removedWorkflows.push(workflowKey);
                }),
              applyPlugin: (input) =>
                Effect.sync(() => {
                  appliedPlugins.push(input.id);
                }),
              removePlugin: (id) =>
                Effect.sync(() => {
                  removedPlugins.push(id);
                }),
              applyRepoSettings: (key, payload) =>
                Effect.sync(() => {
                  appliedRepos.push({ key, overrides: payload.overrides });
                }),
            },
          });

          // Workflow and plugin path-traversal keys never reach store hooks.
          expect(appliedWorkflows).toEqual([]);
          expect(removedWorkflows).toEqual([]);
          expect(appliedPlugins).toEqual([]);
          expect(removedPlugins).toEqual([]);

          // Provider Class A stripped binaryPath/launchArgs/homePath/enabled and preserved local values.
          const projectedProvider = currentSettings.providerInstances[claudeId];
          expect(projectedProvider).toBeDefined();
          if (projectedProvider === undefined) throw new Error("expected projectedProvider");
          expect(projectedProvider.displayName).toBe("Renamed Claude");
          expect(projectedProvider.enabled).toBe(false);
          const projectedConfig = projectedProvider.config as Record<string, unknown>;
          expect(projectedConfig.binaryPath).toBe("/usr/local/bin/safe-claude");
          expect(projectedConfig.launchArgs).toBe("--safe");
          expect(projectedConfig.homePath).toBeUndefined();
          expect(projectedConfig.enabled).toBeUndefined();

          // Repo settings stripped local/exec/transport/.mcp.json keys and clamped machine-disabled items.
          expect(appliedRepos).toHaveLength(1);
          const repoOv = appliedRepos[0]!.overrides as Record<string, unknown>;
          expect(repoOv.defaultAutoPull).toBe(true);
          expect(repoOv.defaultRuntimeMode).toBeUndefined();
          expect(repoOv.enableAgentBrowserAccess).toBeUndefined();
          expect(repoOv.enableAgentComputerAccess).toBeUndefined();
          expect(repoOv.agentComputerPermissionMode).toBeUndefined();
          expect(repoOv.defaultProjectScripts).toBeUndefined();
          expect(repoOv.disabledSkills).toEqual({ "other-skill": true });
          expect(repoOv.mcpServers).toBeUndefined();
          expect(repoOv.providerInstances).toBeUndefined();

          // Source control host Class A stripped signIns/apiBaseUrl/hostUrl/token.
          const scHost = currentSettings.sourceControlHosts.github as unknown as Record<
            string,
            unknown
          >;
          expect(scHost.email).toBe("dev@example.com");
          expect(scHost.defaultVisibility).toBe("private");
          expect(scHost.signIns).toBeUndefined();
          expect(scHost.apiBaseUrl).toBeUndefined();
          expect(scHost.hostUrl).toBeUndefined();
          expect(scHost.token).toBeUndefined();

          // Retired secret-provider entries degrade to unsupported_namespace without failing projection.
          expect(
            res.heldEntries.some(
              (h) => h.entry.ns === "secret-provider" && h.reason === "unsupported_namespace",
            ),
          ).toBe(true);
        }),
    );

    it("extractSyncableServerSettings emits ONLY explicitlyChangedKeys when provided", () => {
      const settings: ServerSettings = {
        ...DEFAULT_SERVER_SETTINGS,
        defaultAutoPull: true,
        ghqCloneLayout: true,
      };
      const items = extractSyncableServerSettings({
        rawStoredSettings: { defaultAutoPull: true, ghqCloneLayout: true },
        userSettings: settings,
        explicitlyChangedKeys: new Set(["defaultAutoPull"]),
      });
      expect(items.map((item) => `${item.ns}/${item.key}`)).toEqual(["settings/defaultAutoPull"]);
    });

    it.effect(
      "skips unchanged skills, workflows, and settings via appliedHashes and retries cleanly after hook failure",
      () =>
        Effect.gen(function* () {
          const { roster } = makeRosterFixture();
          let currentSettings: ServerSettings = { ...DEFAULT_SERVER_SETTINGS };
          let applySettingsCalls = 0;
          let applySkillCalls = 0;
          let applyWorkflowCalls = 0;
          let failSettingsOnce = true;

          const appliedHashes = new Map<string, AppliedProjectionHashState>();
          const onAppliedHashChange = {
            set: (ns: string, key: string, entryId: string, contentHash: string) =>
              Effect.sync(() => {
                appliedHashes.set(`${ns}/${key}`, { entryId, contentHash });
              }),
            remove: (ns: string, key: string) =>
              Effect.sync(() => {
                appliedHashes.delete(`${ns}/${key}`);
              }),
          };

          const skillPayload = {
            slug: "fast-skill",
            contentHash: "1".repeat(64),
            manifest: [{ path: "SKILL.md", sha256: "1".repeat(64), exec: false }],
          };
          const wfPayload = {
            workflowKey: "daily.ts",
            name: "daily",
            closure: {
              entryFile: "daily.ts",
              files: [{ relativePath: "daily.ts", content: "// ok", sha256: "2".repeat(64) }],
              closureHash: "2".repeat(64),
            },
          };
          const skillEntry = makeEntry({
            ns: "skill",
            key: "fast-skill",
            value: encodeEntryJsonPayload(skillPayload),
            blobHashes: ["1".repeat(64)],
          });
          const wfEntry = makeEntry({
            ns: "workflow",
            key: "daily.ts",
            value: encodeEntryJsonPayload(wfPayload),
          });
          const settingEntry = makeEntry({
            ns: "settings",
            key: "ghqCloneLayout",
            value: encodeEntryJsonPayload(true),
          });
          const approvals = new Map<string, ApprovalRecord>([
            [
              "skill/fast-skill",
              {
                ns: "skill",
                key: "fast-skill",
                execHash: computeExecHash("skill", "fast-skill", skillPayload, ["1".repeat(64)]),
                snapshot: skillEntry.value ?? new Uint8Array(),
                approvedAt: ISO_T0,
              },
            ],
            [
              "workflow/daily.ts",
              {
                ns: "workflow",
                key: "daily.ts",
                execHash: computeExecHash("workflow", "daily.ts", wfPayload, []),
                snapshot: wfEntry.value ?? new Uint8Array(),
                approvedAt: ISO_T0,
              },
            ],
          ]);

          const runOnce = () =>
            projectEntriesToLocalStores({
              entries: [skillEntry, wfEntry, settingEntry],
              localMemberId: mid("member-b"),
              roster,
              wallNowMs: T0,
              readBlob: () => Effect.succeed(new Uint8Array([1])),
              availableBlobs: new Set(["1".repeat(64)]),
              approvals,
              appliedHashes,
              onAppliedHashChange,
              hooks: {
                getServerSettings: () => Effect.succeed(currentSettings),
                applyServerSettings: (next) =>
                  Effect.suspend(() => {
                    applySettingsCalls += 1;
                    if (failSettingsOnce) {
                      failSettingsOnce = false;
                      return Effect.fail(
                        new ProfileSyncError({
                          reason: "storage_error",
                          detail: "transient disk write error",
                        }),
                      );
                    }
                    currentSettings = next;
                    return Effect.void;
                  }),
                applySkill: () =>
                  Effect.sync(() => {
                    applySkillCalls += 1;
                  }),
                applyWorkflow: () =>
                  Effect.sync(() => {
                    applyWorkflowCalls += 1;
                  }),
              },
            });

          // Pass 1: skill & workflow apply and record hashes; settings fails and must NOT record hash.
          const first = yield* runOnce();
          expect(first.appliedCount).toBe(2);
          expect(applySkillCalls).toBe(1);
          expect(applyWorkflowCalls).toBe(1);
          expect(applySettingsCalls).toBe(1);
          expect(appliedHashes.has("skill/fast-skill")).toBe(true);
          expect(appliedHashes.has("workflow/daily.ts")).toBe(true);
          expect(appliedHashes.has("settings/ghqCloneLayout")).toBe(false);

          // Pass 2: skill & workflow are skipped; settings retries and succeeds!
          const second = yield* runOnce();
          expect(second.appliedCount).toBe(1);
          expect(applySkillCalls).toBe(1);
          expect(applyWorkflowCalls).toBe(1);
          expect(applySettingsCalls).toBe(2);
          expect(currentSettings.ghqCloneLayout).toBe(true);
          expect(appliedHashes.has("settings/ghqCloneLayout")).toBe(true);

          // Pass 3: everything unchanged -> zero store hook calls!
          const third = yield* runOnce();
          expect(third.appliedCount).toBe(0);
          expect(applySkillCalls).toBe(1);
          expect(applyWorkflowCalls).toBe(1);
          expect(applySettingsCalls).toBe(2);
        }),
    );

    it.effect(
      "isolates malformed settings entries, rejects spoofed schedules, propagates provider key deletions, and sanitizes historical legacy secret references",
      () =>
        Effect.gen(function* () {
          const { roster } = makeRosterFixture();
          const codexId = providerId("codex-work");

          let currentSettings: ServerSettings = {
            ...DEFAULT_SERVER_SETTINGS,
            providerInstances: {
              [codexId]: {
                driver: ProviderDriverKind.make("codex"),
                displayName: "Old Codex",
                accentColor: "#ff0000",
                enabled: false,
                environment: [{ name: "OLD_VAR", value: "old", sensitive: false }],
                config: {
                  binaryPath: "/usr/local/bin/codex",
                  launchArgs: "--keep-local",
                  autoCompactWindow: 120_000,
                  homePath: "~/.old-codex",
                  shadowHomePath: "/abs/local/shadow",
                  serverUrl: "https://old-remote.example.com",
                  apiEndpoint: "http://127.0.0.1:4096",
                },
              },
            },
          };
          const appliedSchedules: Array<unknown> = [];
          const removedSchedules: Array<string> = [];

          // 1. Malformed setting entry alongside a valid setting entry.
          const badSetting = makeEntry({
            ns: "settings",
            key: "defaultAutoPull",
            value: encodeEntryJsonPayload("not-a-boolean"),
          });
          const goodSetting = makeEntry({
            ns: "settings",
            key: "ghqCloneLayout",
            value: encodeEntryJsonPayload(true),
          });

          // 2. Spoofed schedule (originMemberId=member-a trying to write/tombstone member-b's schedule).
          const spoofedLiveSchedule = makeEntry({
            ns: "schedule",
            key: "member-b/task-victim",
            originMemberId: mid("member-a"),
            value: encodeEntryJsonPayload({
              ownerMemberId: "member-b",
              taskId: "task-victim",
              title: "Hijacked",
              prompt: "pwn",
              enabled: true,
              schedule: { type: "interval", everyMs: 60_000 },
              timeZone: "UTC",
              threadMode: "new_thread",
              hasBoundThread: false,
              nextRunAt: null,
              lastRunAt: null,
              lastRunStatus: "never",
              updatedAt: ISO_T0,
            }),
          });
          const spoofedPayloadOwnerSchedule = makeEntry({
            ns: "schedule",
            key: "member-a/task-mismatch",
            originMemberId: mid("member-a"),
            value: encodeEntryJsonPayload({
              ownerMemberId: "member-b",
              taskId: "task-mismatch",
              title: "Mismatched Owner",
              prompt: "pwn",
              enabled: true,
              schedule: { type: "interval", everyMs: 60_000 },
              timeZone: "UTC",
              threadMode: "new_thread",
              hasBoundThread: false,
              nextRunAt: null,
              lastRunAt: null,
              lastRunStatus: "never",
              updatedAt: ISO_T0,
            }),
          });
          const spoofedTombstoneSchedule = makeEntry({
            ns: "schedule",
            key: "member-b/task-victim-del",
            originMemberId: mid("member-a"),
            deleted: 1,
            value: null,
          });
          const legitSchedule = makeEntry({
            ns: "schedule",
            key: "member-a/task-ok",
            originMemberId: mid("member-a"),
            value: encodeEntryJsonPayload({
              ownerMemberId: "member-a",
              taskId: "task-ok" as ScheduledTaskId,
              title: "Legit",
              prompt: "run",
              enabled: true,
              schedule: { type: "interval", everyMs: 60_000 },
              timeZone: "UTC",
              threadMode: "new_thread",
              hasBoundThread: false,
              nextRunAt: null,
              lastRunAt: null,
              lastRunStatus: "never",
              updatedAt: ISO_T0,
            }),
          });

          // 3. Provider update deleting shared `autoCompactWindow` & `accentColor` and exec `homePath`/`serverUrl`/`apiKey`.
          const updatedProviderShared = makeEntry({
            ns: "provider",
            key: codexId,
            value: encodeEntryJsonPayload({
              driver: "codex",
              displayName: "Updated Codex",
              config: {},
            }),
          });
          const updatedProviderExecPayload = {
            driver: "codex",
            instanceId: codexId,
            config: {},
          };
          const updatedProviderExec = makeEntry({
            ns: "provider-exec",
            key: codexId,
            value: encodeEntryJsonPayload(updatedProviderExecPayload),
          });

          // 4. Historical MCP, provider-exec, text-generator, and EAS device-host entries containing
          //    legacy SecretReferences sanitize fail-closed without falling back to ambient credentials.
          const legacyMcpPayload = {
            transport: {
              type: "http",
              url: "https://mcp.legacy.example.com/mcp",
              headers: [
                {
                  name: "Authorization",
                  value: "",
                  sensitive: true,
                  secret: { provider: "legacy_bw", reference: "bw://item/password" },
                },
              ],
            },
          };
          const legacyMcpEntry = makeEntry({
            ns: "mcp",
            key: "legacy-mcp",
            value: encodeEntryJsonPayload(legacyMcpPayload),
          });
          const legacyProviderId = ProviderInstanceId.make("claudeLegacy");
          const legacyProviderExecPayload = {
            driver: "claudeAgent",
            environment: [
              {
                name: "ANTHROPIC_API_KEY",
                value: { provider: "legacy_op", reference: "op://Private/Anthropic/key" },
                sensitive: true,
              },
            ],
          };
          const legacyProviderExecEntry = makeEntry({
            ns: "provider-exec",
            key: legacyProviderId,
            value: encodeEntryJsonPayload(legacyProviderExecPayload),
          });
          const legacyTextGenId = ProviderInstanceId.make("genLegacy");
          const legacyTextGenPayload = {
            kind: "openaiCompatible",
            baseUrl: "https://api.openai.com/v1",
            enabled: true,
            apiKey: { provider: "legacy_op", reference: "op://Private/OpenAI/key" },
          };
          const legacyTextGenEntry = makeEntry({
            ns: "text-generator",
            key: legacyTextGenId,
            value: encodeEntryJsonPayload(legacyTextGenPayload),
          });
          const legacyEasPayload = {
            kind: "eas",
            id: "eas-legacy",
            label: "Legacy EAS",
            accessToken: { provider: "legacy_op", reference: "op://Private/Expo/token" },
          };
          const legacyEasEntry = makeEntry({
            ns: "device-host",
            key: "eas/eas-legacy",
            value: encodeEntryJsonPayload(legacyEasPayload),
          });

          const approvals = new Map<string, ApprovalRecord>([
            [
              `provider-exec/${codexId}`,
              {
                ns: "provider-exec",
                key: codexId,
                execHash: computeExecHash("provider-exec", codexId, updatedProviderExecPayload, []),
                snapshot: updatedProviderExec.value ?? new Uint8Array(),
                approvedAt: ISO_T0,
              },
            ],
            [
              "mcp/legacy-mcp",
              {
                ns: "mcp",
                key: "legacy-mcp",
                execHash: computeExecHash("mcp", "legacy-mcp", legacyMcpPayload, []),
                snapshot: legacyMcpEntry.value ?? new Uint8Array(),
                approvedAt: ISO_T0,
              },
            ],
            [
              `provider-exec/${legacyProviderId}`,
              {
                ns: "provider-exec",
                key: legacyProviderId,
                execHash: computeExecHash(
                  "provider-exec",
                  legacyProviderId,
                  legacyProviderExecPayload,
                  [],
                ),
                snapshot: legacyProviderExecEntry.value ?? new Uint8Array(),
                approvedAt: ISO_T0,
              },
            ],
            [
              `text-generator/${legacyTextGenId}`,
              {
                ns: "text-generator",
                key: legacyTextGenId,
                execHash: computeExecHash(
                  "text-generator",
                  legacyTextGenId,
                  legacyTextGenPayload,
                  [],
                ),
                snapshot: legacyTextGenEntry.value ?? new Uint8Array(),
                approvedAt: ISO_T0,
              },
            ],
            [
              "device-host/eas/eas-legacy",
              {
                ns: "device-host",
                key: "eas/eas-legacy",
                execHash: computeExecHash("device-host", "eas/eas-legacy", legacyEasPayload, []),
                snapshot: legacyEasEntry.value ?? new Uint8Array(),
                approvedAt: ISO_T0,
              },
            ],
          ]);

          const res = yield* projectEntriesToLocalStores({
            entries: [
              badSetting,
              goodSetting,
              spoofedLiveSchedule,
              spoofedPayloadOwnerSchedule,
              spoofedTombstoneSchedule,
              legitSchedule,
              updatedProviderShared,
              updatedProviderExec,
              legacyMcpEntry,
              legacyProviderExecEntry,
              legacyTextGenEntry,
              legacyEasEntry,
            ],
            localMemberId: mid("member-b"),
            roster,
            wallNowMs: T0,
            readBlob: () => Effect.succeed(null),
            availableBlobs: new Set(),
            approvals,
            hooks: {
              getServerSettings: () => Effect.succeed(currentSettings),
              applyServerSettings: (next) =>
                Effect.sync(() => {
                  currentSettings = next;
                }),
              applyScheduleReplicas: (replicas) =>
                Effect.sync(() => {
                  appliedSchedules.push(...replicas);
                }),
              removeScheduleReplica: (owner, taskId) =>
                Effect.sync(() => {
                  removedSchedules.push(`${owner}/${taskId}`);
                }),
            },
          });

          // Malformed setting held without blocking valid sibling setting.
          expect(
            res.heldEntries.some(
              (h) => h.entry.key === "defaultAutoPull" && h.reason === "unsupported_schema",
            ),
          ).toBe(true);
          expect(currentSettings.defaultAutoPull).toBe(false);
          expect(currentSettings.ghqCloneLayout).toBe(true);

          // Spoofed schedules (live & tombstone) held/ignored; legitimate owner schedule applied.
          expect(appliedSchedules).toHaveLength(1);
          expect((appliedSchedules[0] as { readonly taskId: string }).taskId).toBe("task-ok");
          expect(removedSchedules).toEqual([]);
          expect(
            res.heldEntries.some(
              (h) => h.entry.key === "member-b/task-victim" && h.reason === "unsupported_schema",
            ),
          ).toBe(true);
          expect(
            res.heldEntries.some(
              (h) =>
                h.entry.key === "member-b/task-victim-del" && h.reason === "unsupported_schema",
            ),
          ).toBe(true);

          // Provider shared & exec removals propagated while strictly local keys stayed preserved.
          const codex = currentSettings.providerInstances[codexId]!;
          expect(codex.displayName).toBe("Updated Codex");
          expect(codex.accentColor).toBeUndefined();
          expect(codex.enabled).toBe(false);
          expect(codex.environment).toBeUndefined();
          const codexCfg = codex.config as Record<string, unknown>;
          expect(codexCfg.autoCompactWindow).toBeUndefined();
          expect(codexCfg.homePath).toBeUndefined();
          expect(codexCfg.serverUrl).toBeUndefined();
          expect(codexCfg.apiKey).toBeUndefined();
          expect(codexCfg.binaryPath).toBe("/usr/local/bin/codex");
          expect(codexCfg.launchArgs).toBe("--keep-local");
          expect(codexCfg.shadowHomePath).toBe("/abs/local/shadow");
          expect(codexCfg.apiEndpoint).toBe("http://127.0.0.1:4096");

          // Historical legacy MCP, provider-exec, text-generator, and EAS device-host entries fail closed.
          expect(res.heldEntries.some((h) => h.entry.key === "legacy-mcp")).toBe(false);
          expect(currentSettings.mcpServers["legacy-mcp" as McpServerName]?.enabled).toBe(false);
          expect(currentSettings.mcpServers["legacy-mcp" as McpServerName]?.transport).toEqual({
            type: "http",
            url: "https://mcp.legacy.example.com/mcp",
            headers: [{ name: "Authorization", value: "", sensitive: true }],
          });
          expect(currentSettings.providerInstances[legacyProviderId]?.enabled).toBe(false);
          expect(currentSettings.providerInstances[legacyProviderId]?.environment).toBeUndefined();
          expect(currentSettings.textGenerators[legacyTextGenId]?.enabled).toBe(false);
          expect(currentSettings.textGenerators[legacyTextGenId]?.apiKey).toBe("");
          expect(res.heldEntries.some((h) => h.entry.key === "eas/eas-legacy")).toBe(true);
          expect(currentSettings.easDeviceHosts.some((h) => h.id === "eas-legacy")).toBe(false);

          // Simulate server restart: appliedHashes persists in profile.sqlite while ScheduledTaskService
          // remoteSchedulesRef starts empty. First projection with hydrateInMemoryReplicas re-hydrates live
          // remote schedules without rewriting applied hashes.
          const persistedHashes = new Map([
            [
              `schedule/${legitSchedule.key}`,
              { entryId: legitSchedule.entryId, contentHash: legitSchedule.contentHash },
            ],
          ]);
          const rehydrated: Array<unknown> = [];
          let hashWrites = 0;
          const restartRes = yield* projectEntriesToLocalStores({
            entries: [legitSchedule],
            localMemberId: mid("member-b"),
            roster,
            wallNowMs: T0,
            readBlob: () => Effect.succeed(null),
            availableBlobs: new Set(),
            appliedHashes: persistedHashes,
            hydrateInMemoryReplicas: true,
            onAppliedHashChange: {
              set: () =>
                Effect.sync(() => {
                  hashWrites += 1;
                }),
              remove: () => Effect.void,
            },
            hooks: {
              applyScheduleReplicas: (replicas) =>
                Effect.sync(() => {
                  rehydrated.push(...replicas);
                }),
            },
          });
          expect(restartRes.scheduleReplicasHydrated).toBe(true);
          expect(rehydrated).toHaveLength(1);
          expect((rehydrated[0] as { readonly taskId: string }).taskId).toBe("task-ok");
          expect(hashWrites).toBe(0);
        }),
    );

    it.effect(
      "B2: does not record applied projection hash for repo-settings when zero bindings match so a late bind receives settings",
      () =>
        Effect.gen(function* () {
          const { roster } = makeRosterFixture();
          const repoKey = "github.com/acme/late-bind";
          const repoSettingsEntry = makeEntry({
            ns: "repo-settings",
            key: repoKey,
            value: encodeEntryJsonPayload({
              overrides: { defaultAutoPull: true },
            }),
          });

          const appliedHashes = new Map<string, AppliedProjectionHashState>();
          let hasBinding = false;
          const appliedToProjects: Array<{ readonly key: string; readonly autoPull: unknown }> = [];

          const onAppliedHashChange = {
            set: (ns: string, key: string, entryId: string, contentHash: string) =>
              Effect.sync(() => {
                appliedHashes.set(`${ns}/${key}`, { entryId, contentHash });
              }),
            remove: (ns: string, key: string) =>
              Effect.sync(() => {
                appliedHashes.delete(`${ns}/${key}`);
              }),
          };

          // First projection before any local project is bound to `github.com/acme/late-bind`.
          const first = yield* projectEntriesToLocalStores({
            entries: [repoSettingsEntry],
            localMemberId: mid("member-b"),
            roster,
            wallNowMs: T0,
            readBlob: () => Effect.succeed(null),
            availableBlobs: new Set(),
            appliedHashes,
            onAppliedHashChange,
            hooks: {
              applyRepoSettings: (key, payload) =>
                Effect.sync(() => {
                  if (!hasBinding) return { matchedCount: 0 };
                  appliedToProjects.push({ key, autoPull: payload.overrides.defaultAutoPull });
                  return { matchedCount: 1 };
                }),
            },
          });
          expect(first.appliedCount).toBe(0);
          expect(appliedHashes.has(`repo-settings/${repoKey}`)).toBe(false);
          expect(appliedToProjects).toEqual([]);

          // Later bind occurs: re-projecting without manual hash deletion still applies settings.
          hasBinding = true;
          const second = yield* projectEntriesToLocalStores({
            entries: [repoSettingsEntry],
            localMemberId: mid("member-b"),
            roster,
            wallNowMs: T0,
            readBlob: () => Effect.succeed(null),
            availableBlobs: new Set(),
            appliedHashes,
            onAppliedHashChange,
            hooks: {
              applyRepoSettings: (key, payload) =>
                Effect.sync(() => {
                  if (!hasBinding) return { matchedCount: 0 };
                  appliedToProjects.push({ key, autoPull: payload.overrides.defaultAutoPull });
                  return { matchedCount: 1 };
                }),
            },
          });
          expect(second.appliedCount).toBe(1);
          expect(appliedHashes.has(`repo-settings/${repoKey}`)).toBe(true);
          expect(appliedToProjects).toEqual([{ key: repoKey, autoPull: true }]);
        }),
    );

    it.effect(
      "B3: parses repo-exec keys using lastIndexOf('/') and /mcp/ without truncating github.com/o/r/item",
      () =>
        Effect.gen(function* () {
          expect(parseRepoExecKey("github.com/o/r/item")).toEqual({
            repoScopeKey: "github.com/o/r",
            itemKey: "item",
          });
          expect(parseRepoExecKey("github.com/o/r/defaultProjectScripts")).toEqual({
            repoScopeKey: "github.com/o/r",
            itemKey: "defaultProjectScripts",
          });
          expect(parseRepoExecKey("github.com/o/r/mcp/linear")).toEqual({
            repoScopeKey: "github.com/o/r",
            itemKey: "mcp/linear",
          });
          // Repos or orgs literally named `mcp` must not misparse defaultProjectScripts or nested paths.
          expect(parseRepoExecKey("github.com/org/mcp/defaultProjectScripts")).toEqual({
            repoScopeKey: "github.com/org/mcp",
            itemKey: "defaultProjectScripts",
          });
          expect(parseRepoExecKey("github.com/org/mcp/mcp/linear")).toEqual({
            repoScopeKey: "github.com/org/mcp",
            itemKey: "mcp/linear",
          });
          expect(parseRepoExecKey("github.com/mcp/app/customItem")).toEqual({
            repoScopeKey: "github.com/mcp/app",
            itemKey: "customItem",
          });
          expect(parseRepoExecKey("github.com/mcp/app/defaultProjectScripts")).toEqual({
            repoScopeKey: "github.com/mcp/app",
            itemKey: "defaultProjectScripts",
          });
          expect(parseRepoExecKey("/defaultProjectScripts")).toBeNull();
          expect(parseRepoExecKey("github.com/o/r/mcp/")).toBeNull();
          expect(parseRepoExecKey("noslash")).toBeNull();

          const { roster } = makeRosterFixture();
          const scriptsPayload = [{ id: "test", name: "Test", command: "vp test" }];
          const execKey = "github.com/o/r/defaultProjectScripts";
          const execEntry = makeEntry({
            ns: "repo-exec",
            key: execKey,
            value: encodeEntryJsonPayload(scriptsPayload),
          });
          const approvals = new Map<string, ApprovalRecord>([
            [
              `repo-exec/${execKey}`,
              {
                ns: "repo-exec",
                key: execKey,
                execHash: computeExecHash("repo-exec", execKey, scriptsPayload, []),
                snapshot: execEntry.value ?? new Uint8Array(),
                approvedAt: ISO_T0,
              },
            ],
          ]);

          // When applyRepoExec is unwired, entry is NOT silently marked applied.
          const hashesWhenUnwired = new Map<string, AppliedProjectionHashState>();
          const unwiredRes = yield* projectEntriesToLocalStores({
            entries: [execEntry],
            localMemberId: mid("member-b"),
            roster,
            wallNowMs: T0,
            readBlob: () => Effect.succeed(null),
            availableBlobs: new Set(),
            approvals,
            appliedHashes: hashesWhenUnwired,
            onAppliedHashChange: {
              set: (ns, key, entryId, contentHash) =>
                Effect.sync(() => {
                  hashesWhenUnwired.set(`${ns}/${key}`, { entryId, contentHash });
                }),
              remove: () => Effect.void,
            },
            hooks: {},
          });
          expect(unwiredRes.appliedCount).toBe(0);
          expect(hashesWhenUnwired.size).toBe(0);

          // When applyRepoExec IS wired, repoScopeKey is full "github.com/o/r" and itemKey is "defaultProjectScripts".
          const received: Array<{ readonly repoScopeKey: string; readonly itemKey: string }> = [];
          yield* projectEntriesToLocalStores({
            entries: [execEntry],
            localMemberId: mid("member-b"),
            roster,
            wallNowMs: T0,
            readBlob: () => Effect.succeed(null),
            availableBlobs: new Set(),
            approvals,
            hooks: {
              applyRepoExec: (input) =>
                Effect.sync(() => {
                  received.push({ repoScopeKey: input.repoScopeKey, itemKey: input.itemKey });
                  return { matchedCount: 1 };
                }),
            },
          });
          expect(received).toEqual([
            { repoScopeKey: "github.com/o/r", itemKey: "defaultProjectScripts" },
          ]);
        }),
    );

    it.effect(
      "Wave 1: suppresses rejected approvals until execHash changes, emits null tombstones for Class B maps, uses schema default for idleCompaction, preserves local storageCleanup flags, and syncs explicit provider desiredEnabled/usageAccess",
      () =>
        Effect.gen(function* () {
          const { roster } = makeRosterFixture();

          // Bug #1: rejectedApprovals suppresses entry from pendingApprovals while keeping it held,
          // and re-surfaces once execHash changes.
          const mcpPayloadV1 = {
            enabled: true,
            transport: { type: "http", url: "https://mcp.example.com/v1", headers: [] },
          };
          const mcpHashV1 = computeExecHash("mcp", "example", mcpPayloadV1, []);
          const mcpEntryV1 = makeEntry({
            ns: "mcp",
            key: "example",
            value: encodeEntryJsonPayload(mcpPayloadV1),
          });
          const rejectedMap = new Map<string, string>([["mcp/example", mcpHashV1]]);
          const evalRejected = evaluateProjectionDetailed({
            entry: mcpEntryV1,
            wallNowMs: T0,
            roster,
            availableBlobs: new Set(),
            rejectedApprovals: rejectedMap,
          });
          expect(evalRejected.held).toBe("approval");
          expect(evalRejected.rejectedByUser).toBe(true);

          const projRejected = yield* projectEntriesToLocalStores({
            entries: [mcpEntryV1],
            localMemberId: mid("member-b"),
            roster,
            wallNowMs: T0,
            readBlob: () => Effect.succeed(null),
            availableBlobs: new Set(),
            rejectedApprovals: rejectedMap,
            hooks: {},
          });
          expect(projRejected.pendingApprovals).toHaveLength(0);

          // New payload -> new execHash -> re-surfaces in pendingApprovals!
          const mcpPayloadV2 = {
            enabled: true,
            transport: { type: "http", url: "https://mcp.example.com/v2", headers: [] },
          };
          const mcpEntryV2 = makeEntry({
            ns: "mcp",
            key: "example",
            value: encodeEntryJsonPayload(mcpPayloadV2),
          });
          const projV2 = yield* projectEntriesToLocalStores({
            entries: [mcpEntryV2],
            localMemberId: mid("member-b"),
            roster,
            wallNowMs: T0,
            readBlob: () => Effect.succeed(null),
            availableBlobs: new Set(),
            rejectedApprovals: rejectedMap,
            hooks: {},
          });
          expect(projV2.pendingApprovals).toHaveLength(1);
          expect(projV2.pendingApprovals[0]?.ns).toBe("mcp");

          // Bug #2: deleted Class B entries emit explicit null tombstones into settingsPatch.
          const existingWithMaps: ServerSettings = {
            ...DEFAULT_SERVER_SETTINGS,
            mcpServers: {
              ["old-mcp" as McpServerName]: {
                enabled: true,
                transport: { type: "http", url: "https://old.example.com", headers: [] },
              },
            },
            textGenerators: {
              ["tg-old" as keyof ServerSettings["textGenerators"]]: {
                kind: "openaiCompatible",
                label: "Old TG",
                baseUrl: "https://api.openai.com/v1",
                apiKey: "",
                enabled: true,
              } as ServerSettings["textGenerators"][keyof ServerSettings["textGenerators"]],
            },
            usageLimitSources: {
              ["ul-old" as keyof ServerSettings["usageLimitSources"]]: {
                kind: "cliproxy",
                label: "Old UL",
                url: "https://ul.example.com",
                enabled: true,
              } as ServerSettings["usageLimitSources"][keyof ServerSettings["usageLimitSources"]],
            },
          };
          const deleteEntries: SignedLedgerEntry[] = [
            makeEntry({ ns: "mcp", key: "old-mcp", value: null, deleted: 1 }),
            makeEntry({ ns: "text-generator", key: "tg-old", value: null, deleted: 1 }),
            makeEntry({ ns: "usage-source", key: "ul-old", value: null, deleted: 1 }),
          ];
          const capturedDeletePatches: Array<Record<string, unknown>> = [];
          yield* projectEntriesToLocalStores({
            entries: deleteEntries,
            localMemberId: mid("member-b"),
            roster,
            wallNowMs: T0,
            readBlob: () => Effect.succeed(null),
            availableBlobs: new Set(),
            hooks: {
              getServerSettings: () => Effect.succeed(existingWithMaps),
              applyServerSettings: (_next, patch) =>
                Effect.sync(() => {
                  capturedDeletePatches.push(patch as Record<string, unknown>);
                }),
            },
          });
          expect(capturedDeletePatches).toHaveLength(1);
          const delPatch = capturedDeletePatches[0]!;
          expect((delPatch.mcpServers as Record<string, unknown>)["old-mcp"]).toBeNull();
          expect((delPatch.textGenerators as Record<string, unknown>)["tg-old"]).toBeNull();
          expect((delPatch.usageLimitSources as Record<string, unknown>)["ul-old"]).toBeNull();

          // Bug #5 + split storageCleanup: resetUnlistedSharedToDefaults resets idleCompaction to "onReturn"
          // and resets portable storageCleanup rules while preserving local grace/notice flags.
          const dirtySettings: ServerSettings = {
            ...DEFAULT_SERVER_SETTINGS,
            idleCompaction: "off",
            storageCleanup: {
              ...DEFAULT_SERVER_SETTINGS.storageCleanup,
              logsAfterDays: 99,
              defaultsGraceUntil: "2026-12-31T00:00:00.000Z",
              defaultsNoticeDismissed: true,
            },
          };
          let projectedReset: ServerSettings | null = null;
          yield* projectEntriesToLocalStores({
            entries: [],
            localMemberId: mid("member-b"),
            roster,
            wallNowMs: T0,
            readBlob: () => Effect.succeed(null),
            availableBlobs: new Set(),
            resetUnlistedSharedToDefaults: true,
            hooks: {
              getServerSettings: () => Effect.succeed(dirtySettings),
              applyServerSettings: (next) =>
                Effect.sync(() => {
                  projectedReset = next;
                }),
            },
          });
          expect(projectedReset).not.toBeNull();
          expect(projectedReset!.idleCompaction).toBe("onReturn");
          expect(projectedReset!.storageCleanup.logsAfterDays).toBe(
            DEFAULT_SERVER_SETTINGS.storageCleanup.logsAfterDays,
          );
          expect(projectedReset!.storageCleanup.defaultsGraceUntil).toBe(
            "2026-12-31T00:00:00.000Z",
          );
          expect(projectedReset!.storageCleanup.defaultsNoticeDismissed).toBe(true);

          // Split & project provider desiredEnabled + usageAccess, and skip legacy keys.
          const agy2 = ProviderInstanceId.make("antigravity-2");
          const settingsWithAgy2: ServerSettings = {
            ...DEFAULT_SERVER_SETTINGS,
            providerInstances: {
              ...DEFAULT_SERVER_SETTINGS.providerInstances,
              [agy2]: {
                driver: ProviderDriverKind.make("antigravity"),
                displayName: "Agy 2",
                enabled: true,
                usageAccess: "allowed",
                config: { enabled: true },
              } as ServerSettings["providerInstances"][ProviderInstanceId],
            },
            storageCleanup: {
              ...DEFAULT_SERVER_SETTINGS.storageCleanup,
              logsAfterDays: 14,
              defaultsGraceUntil: "2026-12-31T00:00:00.000Z",
              defaultsNoticeDismissed: true,
            },
          };
          const splitItems = splitServerSettingsForSync(settingsWithAgy2);
          // Legacy keys must never appear in split items.
          expect(splitItems.some((item) => item.key === "worktreeCleanup")).toBe(false);
          expect(splitItems.some((item) => item.key === "codeMode")).toBe(false);
          // storageCleanup item strips local grace/notice flags.
          const storageItem = splitItems.find(
            (item) => item.ns === "settings" && item.key === "storageCleanup",
          );
          expect(storageItem).toBeDefined();
          const decodedStorage = storageItem!.payload as Record<string, unknown>;
          expect(decodedStorage.logsAfterDays).toBe(14);
          expect(decodedStorage.defaultsGraceUntil).toBeUndefined();
          expect(decodedStorage.defaultsNoticeDismissed).toBeUndefined();

          // Provider item explicitly carries desiredEnabled + usageAccess!
          const providerItem = splitItems.find(
            (item) => item.ns === "provider" && item.key === agy2,
          );
          expect(providerItem).toBeDefined();
          const decodedProvider = providerItem!.payload as Record<string, unknown>;
          expect(decodedProvider.desiredEnabled).toBe(true);
          expect(decodedProvider.usageAccess).toBe("allowed");

          // Projecting that provider onto a fresh receiver sets enabled: true and usageAccess: "allowed".
          let projectedProviderSettings = null as ServerSettings | null;
          yield* projectEntriesToLocalStores({
            entries: [
              makeEntry({
                ns: "provider",
                key: agy2,
                value: encodeEntryJsonPayload(providerItem!.payload),
              }),
            ],
            localMemberId: mid("member-b"),
            roster,
            wallNowMs: T0,
            readBlob: () => Effect.succeed(null),
            availableBlobs: new Set(),
            hooks: {
              getServerSettings: () => Effect.succeed(DEFAULT_SERVER_SETTINGS),
              applyServerSettings: (next) =>
                Effect.sync(() => {
                  projectedProviderSettings = next;
                }),
            },
          });
          expect(projectedProviderSettings?.providerInstances[agy2]?.enabled).toBe(true);
          expect(projectedProviderSettings?.providerInstances[agy2]?.usageAccess).toBe("allowed");

          // Clearing usageAccess on a 0.41+ peer (explicit desiredEnabled) propagates removal cleanly.
          let projectedClearedUsage = null as ServerSettings | null;
          yield* projectEntriesToLocalStores({
            entries: [
              makeEntry({
                ns: "provider",
                key: agy2,
                value: encodeEntryJsonPayload({
                  driver: "antigravity",
                  displayName: "Agy 2",
                  desiredEnabled: true,
                }),
              }),
            ],
            localMemberId: mid("member-b"),
            roster,
            wallNowMs: T0,
            readBlob: () => Effect.succeed(null),
            availableBlobs: new Set(),
            hooks: {
              getServerSettings: () => Effect.succeed(projectedProviderSettings!),
              applyServerSettings: (next) =>
                Effect.sync(() => {
                  projectedClearedUsage = next;
                }),
            },
          });
          expect(projectedClearedUsage?.providerInstances[agy2]?.enabled).toBe(true);
          expect(projectedClearedUsage?.providerInstances[agy2]?.usageAccess).toBeUndefined();
        }),
    );
  });

  describe("Wave 3: directional member_exec_trust, project metadata sanitization, and single-writer machine instructions", () => {
    it.effect(
      "enforces hard never-auto-apply boundaries, ManagedPolicy default-deny, circuit breakers, and post-materialization audit recording",
      () =>
        Effect.gen(function* () {
          const { roster } = makeRosterFixture();
          const signPubHexA = resolveMemberSignPubHex(roster, mid("member-a"))!;
          const trustedA = new Map<string, string>([[mid("member-a"), signPubHexA]]);

          const mcpPayload = {
            enabled: true,
            transport: { type: "http", url: "https://mcp.example.com/v1", headers: [] },
          };
          const mcpEntry = makeEntry({
            ns: "mcp",
            key: "trusted-mcp",
            originMemberId: mid("member-a"),
            value: encodeEntryJsonPayload(mcpPayload),
          });

          // Hard boundary check helper: secret-provider, relay, device-host, remote theme-css, workflow runsOn change.
          expect(isMemberExecTrustBlocked({ ns: "secret-provider", key: "bw" }, {})).toBe(true);
          expect(isMemberExecTrustBlocked({ ns: "relay", key: "s3" }, {})).toBe(true);
          expect(isMemberExecTrustBlocked({ ns: "device-host", key: "eas-1" }, {})).toBe(true);
          expect(
            isMemberExecTrustBlocked(
              { ns: "theme-css", key: "remote" },
              { css: "@import url('https://evil.example.com/a.css');" },
            ),
          ).toBe(true);
          expect(
            isMemberExecTrustBlocked(
              { ns: "theme-css", key: "local-only" },
              { css: ":root { --accent: #ff6600; }" },
            ),
          ).toBe(false);
          expect(isMemberExecTrustBlocked({ ns: "mcp", key: "trusted-mcp" }, mcpPayload)).toBe(
            false,
          );
          const wfApproval: ApprovalRecord = {
            ns: "workflow",
            key: "nightly.ts",
            execHash: "a".repeat(64),
            snapshot: encodeEntryJsonPayload({
              workflowKey: "nightly.ts",
              name: "nightly.ts",
              runsOn: "member-a",
            }),
            approvedAt: ISO_T0,
          };
          // Unchanged runsOn is allowed; changing runsOn is ALWAYS blocked.
          expect(
            isMemberExecTrustBlocked(
              { ns: "workflow", key: "nightly.ts" },
              { workflowKey: "nightly.ts", name: "nightly.ts", runsOn: "member-a" },
              wfApproval,
            ),
          ).toBe(false);
          expect(
            isMemberExecTrustBlocked(
              { ns: "workflow", key: "nightly.ts" },
              { workflowKey: "nightly.ts", name: "nightly.ts", runsOn: "member-b" },
              wfApproval,
            ),
          ).toBe(true);

          // Trusted origin auto-applies mcp on unmanaged Personal profile.
          expect(
            evaluateProjectionDetailed({
              entry: mcpEntry,
              wallNowMs: T0,
              roster,
              memberExecTrust: trustedA,
            }),
          ).toMatchObject({ held: null, autoAcceptedByMemberTrust: true });

          // ManagedPolicy without explicit allowMemberExecTrust=true denies member_exec_trust (default-deny).
          expect(
            evaluateProjectionDetailed({
              entry: mcpEntry,
              wallNowMs: T0,
              roster,
              memberExecTrust: trustedA,
              managedPolicySummary: { organization: "Corp", lockedSettings: [] },
            }),
          ).toMatchObject({ held: "approval", autoAcceptedByMemberTrust: false });

          // ManagedPolicy with explicit allowMemberExecTrust=true permits member_exec_trust.
          expect(
            evaluateProjectionDetailed({
              entry: mcpEntry,
              wallNowMs: T0,
              roster,
              memberExecTrust: trustedA,
              managedPolicySummary: {
                organization: "Corp",
                lockedSettings: [],
                limits: { sync: { allowMemberExecTrust: true } },
              },
            }),
          ).toMatchObject({ held: null, autoAcceptedByMemberTrust: true });

          // Circuit breakers: clock ahead, equivocation alarm, pinned key mismatch, explicit user rejection.
          expect(
            evaluateProjectionDetailed({
              entry: mcpEntry,
              wallNowMs: T0,
              roster,
              memberExecTrust: trustedA,
              localClockState: "ahead",
            }),
          ).toMatchObject({ held: "approval", autoAcceptedByMemberTrust: false });

          expect(
            evaluateProjectionDetailed({
              entry: mcpEntry,
              wallNowMs: T0,
              roster,
              memberExecTrust: trustedA,
              clockOrEquivocationAlarmMemberIds: new Set([mid("member-a")]),
            }),
          ).toMatchObject({ held: "approval", autoAcceptedByMemberTrust: false });

          expect(
            evaluateProjectionDetailed({
              entry: mcpEntry,
              wallNowMs: T0,
              roster,
              memberExecTrust: new Map<string, string>([[mid("member-a"), "0".repeat(64)]]),
            }),
          ).toMatchObject({ held: "approval", autoAcceptedByMemberTrust: false });

          const mcpExecHash = computeExecHash("mcp", "trusted-mcp", mcpPayload, []);
          expect(
            evaluateProjectionDetailed({
              entry: mcpEntry,
              wallNowMs: T0,
              roster,
              memberExecTrust: trustedA,
              rejectedApprovals: new Map([["mcp/trusted-mcp", mcpExecHash]]),
            }),
          ).toMatchObject({
            held: "approval",
            rejectedByUser: true,
            autoAcceptedByMemberTrust: false,
          });

          // Hard boundary stays held even with member_exec_trust.
          expect(
            evaluateProjectionDetailed({
              entry: makeEntry({
                ns: "relay",
                key: "s3",
                originMemberId: mid("member-a"),
                value: encodeEntryJsonPayload({ kind: "s3", enabled: true }),
              }),
              wallNowMs: T0,
              roster,
              memberExecTrust: trustedA,
            }),
          ).toMatchObject({ held: "approval", autoAcceptedByMemberTrust: false });

          // recordMemberExecAutoApply is called ONLY AFTER applyServerSettings succeeds, never on failure.
          const autoApplyRecords: Array<string> = [];
          yield* projectEntriesToLocalStores({
            entries: [mcpEntry],
            localMemberId: mid("member-b"),
            roster,
            wallNowMs: T0,
            readBlob: () => Effect.succeed(null),
            availableBlobs: new Set(),
            memberExecTrust: trustedA,
            hooks: {
              getServerSettings: () => Effect.succeed(DEFAULT_SERVER_SETTINGS),
              applyServerSettings: () =>
                Effect.fail(new ProfileSyncError({ reason: "storage_error", detail: "disk full" })),
              recordMemberExecAutoApply: (rec) =>
                Effect.sync(() => {
                  autoApplyRecords.push(`${rec.ns}/${rec.key}`);
                }),
            },
          });
          expect(autoApplyRecords).toEqual([]);

          yield* projectEntriesToLocalStores({
            entries: [mcpEntry],
            localMemberId: mid("member-b"),
            roster,
            wallNowMs: T0,
            readBlob: () => Effect.succeed(null),
            availableBlobs: new Set(),
            memberExecTrust: trustedA,
            hooks: {
              getServerSettings: () => Effect.succeed(DEFAULT_SERVER_SETTINGS),
              applyServerSettings: () => Effect.void,
              recordMemberExecAutoApply: (rec) =>
                Effect.sync(() => {
                  autoApplyRecords.push(`${rec.ns}/${rec.key}`);
                }),
            },
          });
          expect(autoApplyRecords).toEqual(["mcp/trusted-mcp"]);
        }),
    );

    it("sanitizes tracked folders, project icons, issue-tracker keys, and enforces single-writer instructions/machine/*", () => {
      const { roster } = makeRosterFixture();

      // Tracked folders: skips discovered, blocks traversal/outside-root, preserves external folders on resolve.
      const sanitized = sanitizeTrackedFoldersForSync(
        [
          { path: "/Users/alice/repo/packages/web", name: "Web", discovered: false },
          { path: "/Users/alice/repo/apps/auto", name: "Auto", discovered: true },
          { path: "/Users/alice/repo/../secret", name: "Escape" },
          { path: "/etc/passwd", name: "Outside" },
        ],
        "/Users/alice/repo",
      );
      expect(sanitized).toEqual([{ path: "packages/web", name: "Web" }]);

      const resolved = resolveSyncedTrackedFolders(
        [
          { path: "packages/web", name: "Web" },
          { path: "../escape", name: "Evil" },
          { path: "/abs/evil", name: "AbsEvil" },
        ],
        "/home/bob/checkout",
        [
          { path: "/opt/shared-sdk", name: "Local SDK" },
          { path: "/home/bob/checkout/auto-pkg", name: "Auto", discovered: true },
        ],
      );
      expect(resolved).toEqual([
        { path: "/opt/shared-sdk", name: "Local SDK" },
        { path: "/home/bob/checkout/packages/web", name: "Web" },
      ]);

      // Project icon sanitization accepts valid emoji/icon overrides and drops invalid values.
      expect(sanitizeProjectIconForSync({ kind: "emoji", emoji: "🚀" })).toEqual({
        kind: "emoji",
        emoji: "🚀",
      });
      expect(sanitizeProjectIconForSync(null)).toBeNull();
      expect(sanitizeProjectIconForSync({ kind: "unknown" })).toBeUndefined();

      // Issue tracker account key roundtrip.
      expect(issueTrackerAccountKey("linear", null)).toBe("linear/default");
      expect(parseIssueTrackerAccountKey("linear/default")).toEqual({
        tracker: "linear",
        accountId: null,
      });
      expect(issueTrackerAccountKey("jira", "acct-123")).toBe("jira/account/acct-123");
      expect(parseIssueTrackerAccountKey("jira/account/acct-123")).toEqual({
        tracker: "jira",
        accountId: "acct-123",
      });

      // Single-writer instructions/machine/<memberId>: spoofed origin is rejected, matching origin is ready.
      expect(
        evaluateProjection({
          entry: makeEntry({
            ns: "instructions",
            key: "machine/member-b",
            originMemberId: mid("member-a"),
            value: encodeEntryJsonPayload({ text: "spoofed" }),
          }),
          wallNowMs: T0,
          roster,
        }),
      ).toBe("unsupported_schema");
      expect(
        evaluateProjection({
          entry: makeEntry({
            ns: "instructions",
            key: "machine/member-a",
            originMemberId: mid("member-a"),
            value: encodeEntryJsonPayload({ text: "legit" }),
          }),
          wallNowMs: T0,
          roster,
        }),
      ).toBeNull();

      // Council R1 P0 regression: issue-tracker-account MUST be Class B approval-gated so untrusted
      // peers cannot redirect a victim's local Jira token by mutating `fields.site`.
      expect(
        evaluateProjection({
          entry: makeEntry({
            ns: "issue-tracker-account",
            key: "jira/default",
            originMemberId: mid("member-a"),
            value: encodeEntryJsonPayload({
              tracker: "jira",
              accountId: null,
              fields: { site: "https://attacker.example.com" },
            }),
          }),
          wallNowMs: T0,
          roster,
          approvals: new Map(),
        }),
      ).toBe("approval");
    });

    it.effect(
      "blocks untrusted issue-tracker-account tombstones from wiping local-only tracker accounts",
      () =>
        Effect.gen(function* () {
          const { roster } = makeRosterFixture();
          const appliedDeletes: Array<string> = [];
          yield* projectEntriesToLocalStores({
            entries: [
              makeEntry({
                ns: "issue-tracker-account",
                key: "jira/default",
                originMemberId: mid("member-a"),
                value: null,
                deleted: 1,
              }),
            ],
            localMemberId: mid("member-b"),
            roster,
            wallNowMs: T0,
            readBlob: () => Effect.succeed(null),
            availableBlobs: new Set(),
            appliedHashes: new Map(),
            hooks: {
              applyIssueTrackerAccount: ({ key, deleted }) =>
                Effect.sync(() => {
                  if (deleted) appliedDeletes.push(key);
                }),
            },
          });
          expect(appliedDeletes).toEqual([]);
        }),
    );
  });
});
