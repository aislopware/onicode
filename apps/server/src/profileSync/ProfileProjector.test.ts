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
  ProviderDriverKind,
  ProviderInstanceId,
  SecretProviderId,
  type SecretReference,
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
  computeExecHash,
  describePendingApproval,
  encodeEntryJsonPayload,
  evaluateMassDeleteBreaker,
  evaluateProjection,
  evaluateProjectionDetailed,
  extractSyncableServerSettings,
  projectEntriesToLocalStores,
  rederiveLocalApprovalsFromDisk,
  resolveMemberSignPubHex,
  sanitizeOtlpUrlForSync,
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
      key: memberRemovedKey(mid("member-revoked")),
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
      key: memberRemovedKey(mid("member-disputed")),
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
      key: memberRemovedKey(mid("member-b")),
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
      const secretRef: SecretReference = {
        provider: SecretProviderId.make("op-work"),
        reference: "op://Work/API/token",
      };
      const basePayload = {
        transport: {
          type: "http",
          url: "https://mcp.example.com/v1",
          headers: [{ name: "Authorization", value: "", sensitive: true, secret: secretRef }],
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
      expect(pending.secretNames).toContain("op-work:op://Work/API/token");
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
      const secretRef: SecretReference = {
        provider: SecretProviderId.make("vault"),
        reference: "secret/api-key",
      };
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
              { name: "VAULT_TOKEN", value: secretRef, sensitive: true },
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
              apiKey: secretRef,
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
              headers: [
                { name: "X-Raw-Token", value: "ghp_secret", sensitive: true },
                { name: "X-Ref-Token", value: "", sensitive: true, secret: secretRef },
              ],
            },
          },
        },
        sourceControlHosts: {
          github: {
            signIns: { "github.com": { token: "gho_local_oauth" } },
            enterpriseHost: "https://ghe.example.com",
            defaultVisibility: "private",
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
      expect(env.find((e) => e.name === "VAULT_TOKEN")?.value).toEqual(secretRef);

      // Remote OpenCode URL & SecretReference sync in provider-exec; loopback OpenCode does not.
      expect(byKey.has("provider-exec/opencode-remote")).toBe(true);
      expect(byKey.has("provider-exec/opencode-local")).toBe(false);

      // MCP splits transport vs switch and strips raw sensitive header values while preserving SecretReference.
      const mcpPayload = byKey.get("mcp/github") as {
        transport: { headers: ReadonlyArray<Record<string, unknown>> };
      };
      expect(mcpPayload.transport.headers.find((h) => h.name === "X-Raw-Token")?.value).toBe("");
      expect(mcpPayload.transport.headers.find((h) => h.name === "X-Ref-Token")?.secret).toEqual(
        secretRef,
      );
      expect(byKey.get("mcp-switch/github")).toEqual({ enabled: true });

      // Source control drops OAuth signIns.
      const scExec = byKey.get("source-control-exec/github") as Record<string, unknown>;
      expect(scExec.enterpriseHost).toBe("https://ghe.example.com");
      expect(scExec.signIns).toBeUndefined();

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
  });
});
