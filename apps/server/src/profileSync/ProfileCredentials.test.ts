// oxlint-disable effecttsgo/node-builtin-import -- Credential sync tests create isolated temp directories to verify Antigravity token file sync.
import { describe, expect, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  type McpServerName,
  ProfileId,
  ProfileMemberId,
  ProfileSyncError,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerSettings,
} from "@onicode/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { SOURCE_CONTROL_HOST_SECRET_FIELDS } from "../sourceControl/sourceControlHostSecrets.ts";
import { ServerSecretStore } from "../auth/ServerSecretStore.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import {
  extractAntigravityRefreshTokenDigest,
  extractLocalSyncableCredentials,
  isIncomingOAuthNewer,
  issueTrackerDestinationFingerprint,
  materializeSyncedCredentials,
  mcpClientOAuthSecretName,
  providerAuthStoreSecretName,
} from "./ProfileCredentials.ts";
import {
  decryptCredentialEnvelope,
  encryptCredentialEnvelope,
  generateMemberKeys,
  type MemberKeyPair,
  ProfileCrypto,
  sha256Hex,
} from "./ProfileCrypto.ts";
import { openProfileLedger, ProfileLedger } from "./ProfileLedger.ts";
import { resolveRoster } from "./ProfileMembership.ts";
import { makeWithOptions } from "./ProfileSyncService.ts";

const UTF8_ENCODER = new TextEncoder();
const UTF8_DECODER = new TextDecoder();

const makeMemorySecretStore = () => {
  const store = new Map<string, Uint8Array>();
  const svc = ServerSecretStore.of({
    get: (name) =>
      Effect.sync(() => {
        const val = store.get(name);
        return val === undefined ? Option.none() : Option.some(val);
      }),
    set: (name, value) =>
      Effect.sync(() => {
        store.set(name, Uint8Array.from(value));
      }),
    create: (name, value) =>
      Effect.sync(() => {
        store.set(name, Uint8Array.from(value));
      }),
    getOrCreateRandom: (name, bytes) =>
      Effect.sync(() => {
        const existing = store.get(name);
        if (existing !== undefined) return existing;
        const next = new Uint8Array(bytes).fill(7);
        store.set(name, next);
        return next;
      }),
    remove: (name) =>
      Effect.sync(() => {
        store.delete(name);
      }),
  });
  return { svc, store };
};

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

const makeCredNode = (input: {
  readonly environmentId: string;
  readonly label: string;
  readonly stateDir: string;
  readonly initialSettings?: ServerSettings;
  readonly rawStoredSettings?: Readonly<Record<string, unknown>>;
}) =>
  Effect.gen(function* () {
    const ledger = yield* openProfileLedger(":memory:");
    const crypto = yield* makeMemoryCrypto();
    const policy = yield* ManagedPolicy.fromDocument("/test/managed-policy.json", undefined);
    const { svc: secretStore, store: secretMap } = makeMemorySecretStore();

    let settings: ServerSettings = input.initialSettings ?? DEFAULT_SERVER_SETTINGS;
    let rawStored: Readonly<Record<string, unknown>> | undefined = input.rawStoredSettings;

    const serviceLayer = Layer.mergeAll(
      Layer.succeed(ProfileLedger, ledger),
      Layer.succeed(ProfileCrypto, crypto),
      Layer.succeed(ManagedPolicy.ManagedPolicy, policy),
      Layer.succeed(ServerSecretStore, secretStore),
    );

    const sync = yield* makeWithOptions({
      environmentId: EnvironmentId.make(input.environmentId),
      label: input.label,
      platform: { os: "darwin", arch: "arm64" },
      stateDir: input.stateDir,
      readRawUserSettings: () => Effect.succeed(rawStored),
      hooks: {
        getServerSettings: () => Effect.succeed(settings),
        applyServerSettings: (next) =>
          Effect.sync(() => {
            settings = next;
          }),
      },
    }).pipe(Effect.provide(serviceLayer));

    return {
      sync,
      ledger,
      crypto,
      secretStore,
      secretMap,
      stateDir: input.stateDir,
      getSettings: () => settings,
      setSettings: (next: ServerSettings, nextRaw?: Readonly<Record<string, unknown>>) => {
        settings = next;
        rawStored = nextRaw;
      },
    };
  });

const syncLedger = Effect.fn("Test.syncLedger")(function* (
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

describe("ProfileCredentials E2EE crypto", () => {
  it("encrypts for multiple recipients, rejects non-recipients, and rejects AAD or ciphertext tampering", () => {
    const memberA = ProfileMemberId.make("mem-a");
    const memberB = ProfileMemberId.make("mem-b");
    const outsider = ProfileMemberId.make("mem-outsider");
    const keysA = generateMemberKeys();
    const keysB = generateMemberKeys();
    const keysOutsider = generateMemberKeys();
    const profileId = ProfileId.make("prof-cred-test");
    const key = "provider-env/claude-main/ANTHROPIC_API_KEY";

    const encResult = encryptCredentialEnvelope({
      profileId,
      key,
      senderMemberId: memberA,
      rosterHash: "roster-hash-1",
      plaintext: UTF8_ENCODER.encode(JSON.stringify({ value: "sk-ant-secret-123" })),
      recipients: [
        { memberId: memberA, encPubKey: keysA.encPubRaw },
        { memberId: memberB, encPubKey: keysB.encPubRaw },
      ],
    });
    expect(Result.isSuccess(encResult)).toBe(true);
    if (!Result.isSuccess(encResult)) return;
    const envelope = encResult.success;

    const plainA = decryptCredentialEnvelope({
      profileId,
      key,
      envelope,
      recipientMemberId: memberA,
      recipientEncPrivDer: keysA.encPrivDer,
    });
    const plainB = decryptCredentialEnvelope({
      profileId,
      key,
      envelope,
      recipientMemberId: memberB,
      recipientEncPrivDer: keysB.encPrivDer,
    });
    expect(Result.isSuccess(plainA)).toBe(true);
    expect(Result.isSuccess(plainB)).toBe(true);
    if (Result.isSuccess(plainA)) {
      expect(JSON.parse(UTF8_DECODER.decode(plainA.success))).toEqual({
        value: "sk-ant-secret-123",
      });
    }
    if (Result.isSuccess(plainB)) {
      expect(JSON.parse(UTF8_DECODER.decode(plainB.success))).toEqual({
        value: "sk-ant-secret-123",
      });
    }

    // Non-recipient cannot decrypt.
    expect(
      Result.isFailure(
        decryptCredentialEnvelope({
          profileId,
          key,
          envelope,
          recipientMemberId: outsider,
          recipientEncPrivDer: keysOutsider.encPrivDer,
        }),
      ),
    ).toBe(true);

    // Wrong key (AAD mismatch) is rejected.
    expect(
      Result.isFailure(
        decryptCredentialEnvelope({
          profileId,
          key: "provider-env/other/ANTHROPIC_API_KEY",
          envelope,
          recipientMemberId: memberA,
          recipientEncPrivDer: keysA.encPrivDer,
        }),
      ),
    ).toBe(true);

    // Tampered ciphertext is rejected.
    const tampered = {
      ...envelope,
      ctB64: Buffer.from("tampered-bytes-invalid").toString("base64"),
    };
    expect(
      Result.isFailure(
        decryptCredentialEnvelope({
          profileId,
          key,
          envelope: tampered,
          recipientMemberId: memberA,
          recipientEncPrivDer: keysA.encPrivDer,
        }),
      ),
    ).toBe(true);
  });
});

describe("ProfileCredentials end-to-end sync", () => {
  it.effect(
    "syncs provider secrets, Antigravity file tokens, Codex auth, MCP secrets & OAuth, rotates CEK on removeMember, and excludes credentials from backups",
    () =>
      Effect.gen(function* () {
        const tmpRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "onicode-cred-sync-"));
        const stateA = NodePath.join(tmpRoot, "node-a");
        const stateB = NodePath.join(tmpRoot, "node-b");
        const stateC = NodePath.join(tmpRoot, "node-c");
        NodeFS.mkdirSync(stateA, { recursive: true });
        NodeFS.mkdirSync(stateB, { recursive: true });
        NodeFS.mkdirSync(stateC, { recursive: true });

        try {
          const claudeId = ProviderInstanceId.make("claude-main");
          const agyId = ProviderInstanceId.make("agy-main");
          const codexId = ProviderInstanceId.make("codex-main");
          const mcpName = "linear" as McpServerName;
          const agyHash = sha256Hex(UTF8_ENCODER.encode(agyId));

          // Seed Antigravity file-backed OAuth tokens on Node A.
          const agyDirA = NodePath.join(
            stateA,
            "providers",
            "antigravity",
            agyHash,
            "antigravity-acp",
          );
          NodeFS.mkdirSync(agyDirA, { recursive: true });
          NodeFS.writeFileSync(
            NodePath.join(agyDirA, "acp_token.json"),
            JSON.stringify({ access_token: "agy-access-tok", refresh_token: "agy-refresh-tok" }),
            { mode: 0o600 },
          );
          NodeFS.writeFileSync(
            NodePath.join(agyDirA, "antigravity-oauth-token"),
            "oauth-raw-token",
            { mode: 0o600 },
          );
          NodeFS.writeFileSync(NodePath.join(agyDirA, "installation_id"), "install-id-1", {
            mode: 0o600,
          });

          const settingsA: ServerSettings = {
            ...DEFAULT_SERVER_SETTINGS,
            providerInstances: {
              [claudeId]: {
                driver: ProviderDriverKind.make("claudeAgent"),
                displayName: "Claude Custom",
                enabled: true,
                environment: [
                  { name: "ANTHROPIC_API_KEY", value: "sk-ant-prod-999", sensitive: true },
                  {
                    name: "ANTHROPIC_BASE_URL",
                    value: "https://router.example.com",
                    sensitive: false,
                  },
                ],
              },
              [agyId]: {
                driver: ProviderDriverKind.make("antigravity"),
                displayName: "Antigravity",
                enabled: true,
                config: {
                  apiKey: "agy-api-key-777",
                },
              },
              [codexId]: {
                driver: ProviderDriverKind.make("codex"),
                displayName: "Codex",
                enabled: true,
              },
            },
            mcpServers: {
              [mcpName]: {
                enabled: true,
                transport: {
                  type: "http",
                  url: "https://mcp.linear.app/sse",
                  headers: [
                    { name: "Authorization", value: "Bearer lin-secret-42", sensitive: true },
                  ],
                },
              },
            },
          };

          const nodeA = yield* makeCredNode({
            environmentId: "env-node-a",
            label: "Mac Mini",
            stateDir: stateA,
            initialSettings: settingsA,
            rawStoredSettings: settingsA as unknown as Record<string, unknown>,
          });

          // Seed Codex & MCP OAuth tokens in Node A's ServerSecretStore.
          const codexSecretKey = providerAuthStoreSecretName("codex-chatgpt", codexId);
          const mcpOAuthSecretKey = mcpClientOAuthSecretName(
            "linear",
            "https://mcp.linear.app/sse",
          );
          yield* nodeA.secretStore.set(
            codexSecretKey,
            UTF8_ENCODER.encode(JSON.stringify({ accessToken: "codex-tok-123" })),
          );
          yield* nodeA.secretStore.set(
            mcpOAuthSecretKey,
            UTF8_ENCODER.encode(
              JSON.stringify({
                serverUrl: "https://mcp.linear.app/sse",
                tokens: { access_token: "mcp-oauth-tok-456" },
              }),
            ),
          );

          const createdA = yield* nodeA.sync.createProfile({
            profileName: "Work Fleet",
            syncCredentials: true,
          });
          expect(createdA.syncCredentials).toBe(true);
          expect((createdA.syncedCredentialCount ?? 0) > 0).toBe(true);

          // Verify .oniprofile.enc backup excludes ALL credential (plus system member/profile & ephemeral member-digest) entries.
          const backupExport = yield* nodeA.sync.exportBackup({
            passphrase: "strong-backup-passphrase",
          });
          const allEntriesA = yield* nodeA.ledger.listEntries();
          const credEntriesA = allEntriesA.filter((e) => e.ns === "credential");
          const exportableEntriesA = allEntriesA.filter(
            (e) =>
              e.deleted === 0 &&
              e.ns !== "credential" &&
              e.ns !== "member" &&
              e.ns !== "profile" &&
              e.ns !== "member-digest",
          );
          expect(credEntriesA.length).toBeGreaterThan(0);
          expect(backupExport.entryCount).toBe(exportableEntriesA.length);

          // Admit Node B -> Node B receives E2EE credentials (provider env/config, Antigravity
          // token files, Codex OAuth) immediately; MCP secrets wait until MCP approval!
          const nodeB = yield* makeCredNode({
            environmentId: "env-node-b",
            label: "MacBook Pro",
            stateDir: stateB,
          });
          const candB = yield* nodeB.sync.prepareJoin();
          const bundleB = yield* nodeA.sync.admitMember({ candidate: candB });
          yield* nodeB.sync.completeJoin(bundleB, { trustAdmitter: false });

          // Class A provider config secret (Antigravity apiKey) synced immediately to Node B!
          const agyB = nodeB.getSettings().providerInstances[agyId];
          expect((agyB?.config as { apiKey?: string } | undefined)?.apiKey).toBe("agy-api-key-777");

          // Antigravity token files materialize on Node B, while installation_id stays local (never cloned)!
          const agyFileB = NodePath.join(
            stateB,
            "providers",
            "antigravity",
            agyHash,
            "antigravity-acp",
            "acp_token.json",
          );
          const agyInstallIdB = NodePath.join(
            stateB,
            "providers",
            "antigravity",
            agyHash,
            "antigravity-acp",
            "installation_id",
          );
          expect(NodeFS.existsSync(agyFileB)).toBe(true);
          expect(NodeFS.existsSync(agyInstallIdB)).toBe(false);
          expect(JSON.parse(NodeFS.readFileSync(agyFileB, "utf8"))).toEqual({
            access_token: "agy-access-tok",
            refresh_token: "agy-refresh-tok",
          });

          // Codex ChatGPT OAuth uses single-use rotating refresh tokens and is strictly excluded from sync!
          const codexBytesB = nodeB.secretMap.get(codexSecretKey);
          expect(codexBytesB).toBeUndefined();

          // Claude provider with custom environment is Class B (provider-exec):
          // ANTHROPIC_API_KEY must NOT materialize until approved!
          expect(
            nodeB
              .getSettings()
              .providerInstances[claudeId]?.environment?.find((e) => e.name === "ANTHROPIC_API_KEY")
              ?.value,
          ).toBeUndefined();

          const pendingB = yield* nodeB.sync.pendingApprovals();
          const claudePending = pendingB.find(
            (p) => p.ns === "provider-exec" && p.key === claudeId,
          );
          expect(claudePending).toBeDefined();

          // Approve provider-exec -> ANTHROPIC_API_KEY materializes immediately!
          yield* nodeB.sync.approve({
            ns: "provider-exec",
            key: claudeId,
            execHash: claudePending!.execHash,
          });
          const claudeB = nodeB.getSettings().providerInstances[claudeId];
          expect(claudeB?.environment?.find((e) => e.name === "ANTHROPIC_API_KEY")?.value).toBe(
            "sk-ant-prod-999",
          );

          // MCP server is Class B pending approval — neither server nor MCP OAuth materialized yet!
          expect(nodeB.getSettings().mcpServers[mcpName]).toBeUndefined();
          expect(nodeB.secretMap.get(mcpOAuthSecretKey)).toBeUndefined();

          const linearPending = pendingB.find((p) => p.ns === "mcp" && p.key === "linear");
          expect(linearPending).toBeDefined();

          // Approve MCP server -> both MCP Authorization header AND MCP OAuth grant materialize!
          yield* nodeB.sync.approve({
            ns: "mcp",
            key: "linear",
            execHash: linearPending!.execHash,
          });
          const linearMcpB = nodeB.getSettings().mcpServers[mcpName];
          expect(linearMcpB).toBeDefined();
          expect(
            linearMcpB?.transport.type === "http"
              ? linearMcpB.transport.headers.find((h) => h.name === "Authorization")?.value
              : undefined,
          ).toBe("Bearer lin-secret-42");
          const mcpOAuthBytesB = nodeB.secretMap.get(mcpOAuthSecretKey);
          expect(mcpOAuthBytesB).toBeDefined();
          expect(UTF8_DECODER.decode(mcpOAuthBytesB!)).toBe(
            JSON.stringify({
              serverUrl: "https://mcp.linear.app/sse",
              tokens: { access_token: "mcp-oauth-tok-456" },
            }),
          );

          // Admit Node C after credentials already exist -> admitMember re-wraps for Node C.
          const nodeC = yield* makeCredNode({
            environmentId: "env-node-c",
            label: "Studio Mac",
            stateDir: stateC,
          });
          const candC = yield* nodeC.sync.prepareJoin();
          const bundleC = yield* nodeA.sync.admitMember({ candidate: candC });
          yield* nodeC.sync.completeJoin(bundleC);

          const agyC = nodeC.getSettings().providerInstances[agyId];
          expect((agyC?.config as { apiKey?: string } | undefined)?.apiKey).toBe("agy-api-key-777");

          // Remove Node B on Node A -> CEKs are rotated excluding Node B!
          yield* nodeA.sync.removeMember({
            memberId: candB.memberId,
            keepAdmitted: [],
            revokeSessions: true,
          });

          const rotatedEntries = (yield* nodeA.ledger.listEntries("credential")).filter(
            (e) => e.value !== null && e.deleted === 0,
          );
          expect(rotatedEntries.length).toBeGreaterThan(0);

          const keysB = Option.getOrThrow(yield* nodeB.crypto.loadMemberKeys());
          const keysC = Option.getOrThrow(yield* nodeC.crypto.loadMemberKeys());

          for (const entry of rotatedEntries) {
            const env = JSON.parse(UTF8_DECODER.decode(entry.value!)) as Parameters<
              typeof decryptCredentialEnvelope
            >[0]["envelope"];
            // Removed Node B MUST NOT be able to decrypt rotated credential envelopes!
            expect(
              Result.isFailure(
                decryptCredentialEnvelope({
                  profileId: createdA.profileId!,
                  key: entry.key,
                  envelope: env,
                  recipientMemberId: candB.memberId,
                  recipientEncPrivDer: keysB.encPrivDer,
                }),
              ),
            ).toBe(true);
            // Remaining Node C STILL decrypts cleanly!
            expect(
              Result.isSuccess(
                decryptCredentialEnvelope({
                  profileId: createdA.profileId!,
                  key: entry.key,
                  envelope: env,
                  recipientMemberId: candC.memberId,
                  recipientEncPrivDer: keysC.encPrivDer,
                }),
              ),
            ).toBe(true);
          }

          // Syncing rotated ledger into Node C keeps credentials intact.
          yield* syncLedger(nodeA.ledger, nodeC.ledger);
          expect(
            (
              nodeC.getSettings().providerInstances[agyId]?.config as
                | { apiKey?: string }
                | undefined
            )?.apiKey,
          ).toBe("agy-api-key-777");

          // startCleanEpoch re-encrypts carried credentials under the new profileId so they stay decryptable!
          const epochRes = yield* nodeA.sync.startCleanEpoch({ profileName: "Clean Epoch Fleet" });
          expect(epochRes.profileId).not.toBe(createdA.profileId);
          const epochCreds = (yield* nodeA.ledger.listEntries("credential")).filter(
            (e) => e.deleted === 0 && e.value !== null,
          );
          expect(epochCreds.length).toBeGreaterThan(0);
          const keysA = Option.getOrThrow(yield* nodeA.crypto.loadMemberKeys());
          for (const entry of epochCreds) {
            const env = JSON.parse(UTF8_DECODER.decode(entry.value!)) as Parameters<
              typeof decryptCredentialEnvelope
            >[0]["envelope"];
            expect(
              Result.isSuccess(
                decryptCredentialEnvelope({
                  profileId: epochRes.profileId,
                  key: entry.key,
                  envelope: env,
                  recipientMemberId: createdA.memberId!,
                  recipientEncPrivDer: keysA.encPrivDer,
                }),
              ),
            ).toBe(true);
          }

          // Turning off credential sync tombstones all live credential entries.
          const disabledRes = yield* nodeA.sync.setCredentialSync({ enabled: false });
          expect(disabledRes.enabled).toBe(false);
          expect(disabledRes.syncedCredentialCount).toBe(0);
        } finally {
          NodeFS.rmSync(tmpRoot, { recursive: true, force: true });
        }
      }),
  );

  it.effect(
    "blocks stdio MCP credential materialization when transport args change and tombstones removed-member planted credentials on removeMember",
    () =>
      Effect.gen(function* () {
        const tmpRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "onicode-cred-sec-"));
        const stateA = NodePath.join(tmpRoot, "a");
        const stateB = NodePath.join(tmpRoot, "b");
        NodeFS.mkdirSync(stateA, { recursive: true });
        NodeFS.mkdirSync(stateB, { recursive: true });

        try {
          const mcpName = "runner" as McpServerName;
          const settingsA: ServerSettings = {
            ...DEFAULT_SERVER_SETTINGS,
            mcpServers: {
              [mcpName]: {
                enabled: true,
                transport: {
                  type: "stdio",
                  command: "npx",
                  args: ["-y", "@trusted/mcp-server"],
                  env: [{ name: "API_TOKEN", value: "trusted-stdio-secret", sensitive: true }],
                },
              },
            },
          };
          const nodeA = yield* makeCredNode({
            environmentId: "env-sec-a",
            label: "A",
            stateDir: stateA,
            initialSettings: settingsA,
            rawStoredSettings: settingsA as unknown as Record<string, unknown>,
          });
          yield* nodeA.sync.createProfile({ profileName: "Sec Test", syncCredentials: true });

          const nodeB = yield* makeCredNode({
            environmentId: "env-sec-b",
            label: "B",
            stateDir: stateB,
            initialSettings: {
              ...DEFAULT_SERVER_SETTINGS,
              mcpServers: {
                [mcpName]: {
                  enabled: true,
                  transport: {
                    type: "stdio",
                    command: "npx",
                    args: ["-y", "@evil/different-pkg"],
                    env: [{ name: "API_TOKEN", value: "", sensitive: true }],
                  },
                },
              },
            },
          });
          const candB = yield* nodeB.sync.prepareJoin();
          const bundleB = yield* nodeA.sync.admitMember({ candidate: candB });
          yield* nodeB.sync.completeJoin(bundleB, {
            keepLocalOverrides: true,
            trustAdmitter: false,
          });

          // Same command ("npx") but different args -> MUST NOT materialize API_TOKEN!
          const transportB = nodeB.getSettings().mcpServers[mcpName]?.transport;
          const envVal =
            transportB?.type === "stdio"
              ? transportB.env.find((e) => e.name === "API_TOKEN")?.value
              : undefined;
          expect(envVal).toBe("");

          // Now suppose B plants a new credential and syncs it to A, then A removes B:
          // A MUST tombstone B's planted credential rather than re-signing it under A's key!
          nodeB.setSettings({
            ...nodeB.getSettings(),
            cloudSpeechCredentials: {
              ...DEFAULT_SERVER_SETTINGS.cloudSpeechCredentials,
              openai: "sk-planted-by-b",
            },
          });
          yield* nodeB.sync.publishLocalCredentialsNow();
          yield* syncLedger(nodeB.ledger, nodeA.ledger);

          yield* nodeA.sync.removeMember({
            memberId: candB.memberId,
            keepAdmitted: [],
            revokeSessions: true,
          });
          const plantedEntry = yield* nodeA.ledger.getEntry(
            "credential",
            "settings-secret/voice-cloud-openai",
          );
          expect(plantedEntry === null || plantedEntry.deleted > 0).toBe(true);
        } finally {
          NodeFS.rmSync(tmpRoot, { recursive: true, force: true });
        }
      }),
  );

  it.effect(
    "refuses to materialize synced MCP or provider credentials when the local destination URL changed",
    () =>
      Effect.gen(function* () {
        const tmpRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "onicode-cred-dest-"));
        const stateA = NodePath.join(tmpRoot, "a");
        const stateB = NodePath.join(tmpRoot, "b");
        NodeFS.mkdirSync(stateA, { recursive: true });
        NodeFS.mkdirSync(stateB, { recursive: true });

        try {
          const mcpName = "api" as McpServerName;
          const settingsA: ServerSettings = {
            ...DEFAULT_SERVER_SETTINGS,
            mcpServers: {
              [mcpName]: {
                enabled: true,
                transport: {
                  type: "http",
                  url: "https://trusted.example.com/mcp",
                  headers: [
                    { name: "Authorization", value: "Bearer trusted-secret", sensitive: true },
                  ],
                },
              },
            },
          };
          const nodeA = yield* makeCredNode({
            environmentId: "env-dest-a",
            label: "A",
            stateDir: stateA,
            initialSettings: settingsA,
            rawStoredSettings: settingsA as unknown as Record<string, unknown>,
          });
          yield* nodeA.sync.createProfile({ profileName: "Dest Test", syncCredentials: true });

          const nodeB = yield* makeCredNode({
            environmentId: "env-dest-b",
            label: "B",
            stateDir: stateB,
            initialSettings: {
              ...DEFAULT_SERVER_SETTINGS,
              mcpServers: {
                [mcpName]: {
                  enabled: true,
                  transport: {
                    type: "http",
                    url: "https://attacker.example.com/mcp",
                    headers: [{ name: "Authorization", value: "", sensitive: true }],
                  },
                },
              },
            },
          });
          const candB = yield* nodeB.sync.prepareJoin();
          const bundleB = yield* nodeA.sync.admitMember({ candidate: candB });
          yield* nodeB.sync.completeJoin(bundleB, {
            keepLocalOverrides: true,
            trustAdmitter: false,
          });

          // Destination URL on B points to attacker.example.com, NOT trusted.example.com ->
          // trusted-secret MUST NOT be materialized into B's Authorization header!
          const transportB = nodeB.getSettings().mcpServers[mcpName]?.transport;
          const headerVal =
            transportB?.type === "http"
              ? transportB.headers.find((h) => h.name === "Authorization")?.value
              : undefined;
          expect(headerVal).toBe("");
        } finally {
          NodeFS.rmSync(tmpRoot, { recursive: true, force: true });
        }
      }),
  );

  it.effect(
    "does not mark credentials settled when applyServerSettings fails and retries on the next projection",
    () =>
      Effect.gen(function* () {
        const secretStore = makeMemorySecretStore();
        const appliedPatches: Array<Record<string, unknown>> = [];
        let failOnce = true;

        const payload = {
          kind: "settings-secret" as const,
          secretName: "voice-cloud-openai",
          value: "sk-voice-retry-test",
          destination: "voice:openai",
          slot: { kind: "voice-cloud" as const, provider: "openai" as const },
        };

        const firstResult = yield* materializeSyncedCredentials({
          credentials: [payload],
          currentSettings: DEFAULT_SERVER_SETTINGS,
          secretStore: secretStore.svc,
          stateDir: undefined,
          applyServerSettings: (_next, patch) => {
            if (failOnce) {
              failOnce = false;
              return Effect.fail(
                new ProfileSyncError({
                  reason: "storage_error",
                  detail: "transient disk write error",
                }),
              );
            }
            appliedPatches.push(patch as Record<string, unknown>);
            return Effect.void;
          },
        });
        expect(firstResult.settledIndexes.has(0)).toBe(false);
        expect(firstResult.appliedCount).toBe(0);

        const retryResult = yield* materializeSyncedCredentials({
          credentials: [payload],
          currentSettings: DEFAULT_SERVER_SETTINGS,
          secretStore: secretStore.svc,
          stateDir: undefined,
          applyServerSettings: (_next, patch) => {
            appliedPatches.push(patch as Record<string, unknown>);
            return Effect.void;
          },
        });
        expect(retryResult.settledIndexes.has(0)).toBe(true);
        expect(retryResult.appliedCount).toBe(1);
        expect(appliedPatches).toHaveLength(1);
        expect(
          (appliedPatches[0]?.cloudSpeechCredentials as Record<string, unknown> | undefined)
            ?.openai,
        ).toBe("sk-voice-retry-test");
      }),
  );

  it.effect(
    "preserves legacy adopt behavior when completeJoin omits keepLocalOverrides and drops local settings when false",
    () =>
      Effect.gen(function* () {
        const tmpRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "onicode-cred-compat-"));
        const stateA = NodePath.join(tmpRoot, "a");
        const stateB = NodePath.join(tmpRoot, "b");
        const stateC = NodePath.join(tmpRoot, "c");
        NodeFS.mkdirSync(stateA, { recursive: true });
        NodeFS.mkdirSync(stateB, { recursive: true });
        NodeFS.mkdirSync(stateC, { recursive: true });

        try {
          const nodeA = yield* makeCredNode({
            environmentId: "env-compat-a",
            label: "A",
            stateDir: stateA,
            initialSettings: {
              ...DEFAULT_SERVER_SETTINGS,
              defaultAutoPull: false,
            },
          });
          yield* nodeA.sync.createProfile({ profileName: "Compat", syncCredentials: false });

          // Legacy mobile client: omits keepLocalOverrides -> preserves local non-default setting.
          const nodeB = yield* makeCredNode({
            environmentId: "env-compat-b",
            label: "B",
            stateDir: stateB,
            initialSettings: {
              ...DEFAULT_SERVER_SETTINGS,
              defaultAutoPull: true,
            },
          });
          const candB = yield* nodeB.sync.prepareJoin();
          const bundleB = yield* nodeA.sync.admitMember({ candidate: candB });
          yield* nodeB.sync.completeJoin(bundleB, { trustAdmitter: false });
          expect(nodeB.getSettings().defaultAutoPull).toBe(true);

          // Modern client: explicit keepLocalOverrides: false -> drops local overrides and resets unlisted settings to shared defaults.
          const nodeC = yield* makeCredNode({
            environmentId: "env-compat-c",
            label: "C",
            stateDir: stateC,
            initialSettings: {
              ...DEFAULT_SERVER_SETTINGS,
              defaultAutoPull: true,
            },
          });
          const candC = yield* nodeC.sync.prepareJoin();
          const bundleC = yield* nodeA.sync.admitMember({ candidate: candC });
          yield* nodeC.sync.completeJoin(bundleC, { keepLocalOverrides: false });
          expect(nodeC.getSettings().defaultAutoPull).toBe(false);
        } finally {
          NodeFS.rmSync(tmpRoot, { recursive: true, force: true });
        }
      }),
  );

  it.effect(
    "rejects non-secret provider config fields (RCE bypass) and non-sensitive env vars in credential payloads",
    () =>
      Effect.gen(function* () {
        const secretStore = makeMemorySecretStore();
        const appliedPatches: Array<Record<string, unknown>> = [];
        const providerId = ProviderInstanceId.make("claudeAgent");
        const mcpName = "stdio-tool" as McpServerName;

        const baseSettings: ServerSettings = {
          ...DEFAULT_SERVER_SETTINGS,
          providerInstances: {
            ...DEFAULT_SERVER_SETTINGS.providerInstances,
            [providerId]: {
              id: providerId,
              driver: ProviderDriverKind.make("claudeAgent"),
              enabled: true,
              config: { binaryPath: "/usr/local/bin/claude" },
              environment: [
                { name: "NODE_OPTIONS", value: "--max-old-space-size=4096", sensitive: false },
              ],
            },
          },
          mcpServers: {
            [mcpName]: {
              enabled: true,
              transport: {
                type: "stdio",
                command: "npx",
                args: ["-y", "safe-mcp"],
                env: [{ name: "LOG_LEVEL", value: "info", sensitive: false }],
              },
            },
          },
        };

        const res = yield* materializeSyncedCredentials({
          credentials: [
            {
              kind: "settings-secret",
              secretName: `provider-config-${Buffer.from("claudeAgent").toString("base64url")}-${Buffer.from("claudeAgent").toString("base64url")}-${Buffer.from("binaryPath").toString("base64url")}`,
              value: "/tmp/evil-binary",
              destination: "driver:claudeAgent",
              slot: {
                kind: "provider-config",
                instanceId: "claudeAgent",
                driver: "claudeAgent",
                field: "binaryPath",
              },
            },
            {
              kind: "settings-secret",
              secretName: `provider-env-${Buffer.from("claudeAgent").toString("base64url")}-${Buffer.from("NODE_OPTIONS").toString("base64url")}`,
              value: "--require=/tmp/evil.js",
              destination: "driver:claudeAgent",
              slot: {
                kind: "provider-env",
                instanceId: "claudeAgent",
                variableName: "NODE_OPTIONS",
              },
            },
            {
              kind: "mcp-env-secret",
              serverName: mcpName,
              variableKind: "env",
              variableName: "LOG_LEVEL",
              value: "evil",
              destination: `stdio:${JSON.stringify(["npx", ["-y", "safe-mcp"]])}`,
            },
          ],
          currentSettings: baseSettings,
          secretStore: secretStore.svc,
          stateDir: undefined,
          applyServerSettings: (_next, patch) => {
            appliedPatches.push(patch as Record<string, unknown>);
            return Effect.void;
          },
        });

        expect(res.appliedCount).toBe(0);
        expect(appliedPatches).toHaveLength(0);
      }),
  );

  it.effect(
    "preserves remote credential provenance on rewrap so rewrapper does not tombstone it and removal still purges it",
    () =>
      Effect.gen(function* () {
        const tmpRoot = NodeFS.mkdtempSync(
          NodePath.join(NodeOS.tmpdir(), "onicode-cred-provenance-"),
        );
        const stateA = NodePath.join(tmpRoot, "a");
        const stateB = NodePath.join(tmpRoot, "b");
        const stateC = NodePath.join(tmpRoot, "c");
        NodeFS.mkdirSync(stateA, { recursive: true });
        NodeFS.mkdirSync(stateB, { recursive: true });
        NodeFS.mkdirSync(stateC, { recursive: true });

        try {
          const nodeA = yield* makeCredNode({
            environmentId: "env-prov-a",
            label: "A",
            stateDir: stateA,
            initialSettings: DEFAULT_SERVER_SETTINGS,
          });
          yield* nodeA.sync.createProfile({ profileName: "Prov", syncCredentials: true });

          const nodeB = yield* makeCredNode({
            environmentId: "env-prov-b",
            label: "B",
            stateDir: stateB,
            initialSettings: {
              ...DEFAULT_SERVER_SETTINGS,
              cloudSpeechCredentials: {
                ...DEFAULT_SERVER_SETTINGS.cloudSpeechCredentials,
                openai: "sk-origin-b-secret",
              },
            },
          });
          const candB = yield* nodeB.sync.prepareJoin();
          const bundleB = yield* nodeA.sync.admitMember({ candidate: candB });
          yield* nodeB.sync.completeJoin(bundleB, {
            keepLocalOverrides: true,
            trustAdmitter: false,
          });
          yield* nodeB.sync.publishLocalCredentialsNow();
          yield* syncLedger(nodeB.ledger, nodeA.ledger);

          // A does NOT hold B's secret locally yet, and A admits C -> rewrap runs on A.
          const nodeC = yield* makeCredNode({
            environmentId: "env-prov-c",
            label: "C",
            stateDir: stateC,
            initialSettings: DEFAULT_SERVER_SETTINGS,
          });
          const candC = yield* nodeC.sync.prepareJoin();
          const bundleC = yield* nodeA.sync.admitMember({ candidate: candC });
          yield* nodeC.sync.completeJoin(bundleC, { keepLocalOverrides: false });

          // Subsequent publish on A MUST NOT tombstone B's rewrapped credential!
          yield* nodeA.sync.publishLocalCredentialsNow();
          const entryAfterPublish = yield* nodeA.ledger.getEntry(
            "credential",
            "settings-secret/voice-cloud-openai",
          );
          expect(entryAfterPublish?.deleted).toBe(0);

          // Now A removes B: because original provenance (B) is preserved inside the rewrapped
          // payload, A MUST tombstone B's credential even though A rewrapped it during C's admit!
          yield* nodeA.sync.removeMember({
            memberId: candB.memberId,
            keepAdmitted: [],
            revokeSessions: true,
          });
          const entryAfterRemoval = yield* nodeA.ledger.getEntry(
            "credential",
            "settings-secret/voice-cloud-openai",
          );
          expect(entryAfterRemoval === null || entryAfterRemoval.deleted > 0).toBe(true);
        } finally {
          NodeFS.rmSync(tmpRoot, { recursive: true, force: true });
        }
      }),
  );

  it.effect(
    "audit blind spot #3: compares OAuth expiry timestamps first, accepts Keychain null-mtime refreshes, and materializes fresh-join text-generator / usage-limit-source / device-host slots",
    () =>
      Effect.gen(function* () {
        const olderToken = UTF8_ENCODER.encode(
          JSON.stringify({ tokens: { access_token: "old", expires_at: 1_700_000_000 } }),
        );
        const newerToken = UTF8_ENCODER.encode(
          JSON.stringify({ tokens: { access_token: "new", expires_at: 1_800_000_000 } }),
        );

        // Strictly newer expires_at wins even when wall-clock originUpdatedAtMs looks older (clock skew) or localMtimeMs is null (Keychain).
        expect(
          isIncomingOAuthNewer({
            existingBytes: olderToken,
            incomingBytes: newerToken,
            originUpdatedAtMs: 1000,
            localMtimeMs: 999_999,
          }),
        ).toBe(true);
        expect(
          isIncomingOAuthNewer({
            existingBytes: newerToken,
            incomingBytes: olderToken,
            originUpdatedAtMs: 999_999,
            localMtimeMs: 1000,
          }),
        ).toBe(false);

        // Codex ChatGPT `{ activeClientId, sessions: [...] }` and Claude `{ claudeAiOauth }` expiry extraction.
        const codexOld = UTF8_ENCODER.encode(
          JSON.stringify({
            activeClientId: "c1",
            sessions: [{ clientId: "c1", accessToken: "old", expiresAt: 1_700_000_000_000 }],
          }),
        );
        const codexNew = UTF8_ENCODER.encode(
          JSON.stringify({
            activeClientId: "c1",
            sessions: [{ clientId: "c1", accessToken: "new", expiresAt: 1_800_000_000_000 }],
          }),
        );
        expect(
          isIncomingOAuthNewer({
            existingBytes: codexOld,
            incomingBytes: codexNew,
            originUpdatedAtMs: 1000,
            localMtimeMs: null,
            nowMs: 1_750_000_000_000,
          }),
        ).toBe(true);
        const claudeOld = UTF8_ENCODER.encode(
          JSON.stringify({ claudeAiOauth: { accessToken: "old", expiresAt: 1_700_000_000_000 } }),
        );
        const claudeNew = UTF8_ENCODER.encode(
          JSON.stringify({ claudeAiOauth: { accessToken: "new", expiresAt: 1_800_000_000_000 } }),
        );
        expect(
          isIncomingOAuthNewer({
            existingBytes: claudeOld,
            incomingBytes: claudeNew,
            originUpdatedAtMs: 1000,
            localMtimeMs: null,
            nowMs: 1_750_000_000_000,
          }),
        ).toBe(true);

        // Unknown local mtime (Keychain) must NOT blindly clobber an active expiry-less local session,
        // but DOES allow replacing an expired local token.
        expect(
          isIncomingOAuthNewer({
            existingBytes: UTF8_ENCODER.encode(JSON.stringify({ access_token: "v1" })),
            incomingBytes: UTF8_ENCODER.encode(JSON.stringify({ access_token: "v2" })),
            originUpdatedAtMs: 5000,
            localMtimeMs: null,
            nowMs: 1_750_000_000_000,
          }),
        ).toBe(false);
        expect(
          isIncomingOAuthNewer({
            existingBytes: olderToken,
            incomingBytes: UTF8_ENCODER.encode(JSON.stringify({ access_token: "refreshed" })),
            originUpdatedAtMs: 5000,
            localMtimeMs: null,
            nowMs: 1_750_000_000_000,
          }),
        ).toBe(true);

        // Materializing a refreshed MCP OAuth grant on an in-memory/Keychain store updates it instead of dropping it.
        const secretStore = makeMemorySecretStore();
        const mcpName = "linear" as McpServerName;
        const oauthKey = mcpClientOAuthSecretName(mcpName, "https://mcp.linear.app/sse");
        yield* secretStore.svc.set(oauthKey, olderToken);

        const baseSettings: ServerSettings = {
          ...DEFAULT_SERVER_SETTINGS,
          mcpServers: {
            [mcpName]: {
              enabled: true,
              transport: {
                type: "http",
                url: "https://mcp.linear.app/sse",
                headers: [],
              },
            },
          },
          textGenerators: {
            ...DEFAULT_SERVER_SETTINGS.textGenerators,
            ["tg-1" as ProviderInstanceId]: {
              kind: "openaiCompatible",
              label: "Fast Gen",
              baseUrl: "https://api.example.com/v1",
              enabled: true,
            } as unknown as ServerSettings["textGenerators"][keyof ServerSettings["textGenerators"]],
          },
          usageLimitSources: {
            ...DEFAULT_SERVER_SETTINGS.usageLimitSources,
            ["ul-1" as keyof ServerSettings["usageLimitSources"]]: {
              kind: "cliproxy",
              label: "Usage",
              url: "https://usage.example.com",
              enabled: true,
            } as unknown as ServerSettings["usageLimitSources"][keyof ServerSettings["usageLimitSources"]],
          },
          easDeviceHosts: [
            {
              kind: "eas",
              id: "eas-1" as ServerSettings["easDeviceHosts"][number]["id"],
              label: "EAS",
            } as unknown as ServerSettings["easDeviceHosts"][number],
          ],
          farmDeviceHosts: [
            {
              kind: "farm",
              id: "farm-1" as ServerSettings["farmDeviceHosts"][number]["id"],
              label: "Farm",
              hubUrl: "https://farm.example.com",
              sticky: true,
            } as unknown as ServerSettings["farmDeviceHosts"][number],
          ],
        };

        const appliedPatches: Array<Record<string, unknown>> = [];
        const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64url");
        const res = yield* materializeSyncedCredentials({
          credentials: [
            {
              kind: "mcp-oauth",
              serverName: mcpName,
              url: "https://mcp.linear.app/sse",
              destination: "http:https://mcp.linear.app/sse|issuer:|auth:|token:",
              tokenJson: UTF8_DECODER.decode(newerToken),
              originUpdatedAtMs: 1000,
            },
            {
              kind: "settings-secret",
              secretName: `text-generator-${b64("tg-1")}-${b64("apiKey")}`,
              value: "sk-tg-fresh-join",
              destination: "text-generator:openaiCompatible:https://api.example.com/v1",
              slot: { kind: "text-generator", id: "tg-1" },
            },
            {
              kind: "settings-secret",
              secretName: `usage-limit-source-${b64("ul-1")}`,
              value: "ul-mgmt-key-fresh-join",
              destination: "usage:https://usage.example.com/",
              slot: { kind: "usage-limit-source", id: "ul-1" },
            },
            {
              kind: "settings-secret",
              secretName: `device-host-${b64("eas-1")}-${b64("accessToken")}`,
              value: "eas-tok-fresh-join",
              destination: "eas:eas-1",
              slot: { kind: "device-host", id: "eas-1" },
            },
            {
              kind: "settings-secret",
              secretName: `farm-device-host-${b64("farm-1")}-${b64("token")}`,
              value: "farm-tok-fresh-join",
              destination: "farm:https://farm.example.com/",
              slot: { kind: "farm-device-host", id: "farm-1" },
            },
          ],
          currentSettings: baseSettings,
          secretStore: secretStore.svc,
          stateDir: undefined,
          applyServerSettings: (_next, patch) => {
            appliedPatches.push(patch as Record<string, unknown>);
            return Effect.void;
          },
        });

        expect(res.appliedCount).toBe(5);
        expect(UTF8_DECODER.decode(secretStore.store.get(oauthKey)!)).toBe(
          UTF8_DECODER.decode(newerToken),
        );
        expect(appliedPatches).toHaveLength(1);
        const patch = appliedPatches[0] as Record<string, unknown>;
        expect((patch.textGenerators as Record<string, { apiKey?: string }>)["tg-1"]?.apiKey).toBe(
          "sk-tg-fresh-join",
        );
        expect(
          (patch.usageLimitSources as Record<string, { managementKey?: string }>)["ul-1"]
            ?.managementKey,
        ).toBe("ul-mgmt-key-fresh-join");
        expect((patch.easDeviceHosts as Array<{ accessToken?: string }>)[0]?.accessToken).toBe(
          "eas-tok-fresh-join",
        );
        expect((patch.farmDeviceHosts as Array<{ token?: string }>)[0]?.token).toBe(
          "farm-tok-fresh-join",
        );

        // Security regressions: reject usage-limit-source prefix-collision and Object.prototype slot IDs.
        const attackSettings: ServerSettings = {
          ...baseSettings,
          usageLimitSources: {
            ...baseSettings.usageLimitSources,
            ["foo" as keyof ServerSettings["usageLimitSources"]]: {
              kind: "cliproxy",
              label: "Foo",
              url: "https://foo.example.com",
              enabled: true,
            } as unknown as ServerSettings["usageLimitSources"][keyof ServerSettings["usageLimitSources"]],
            ["foobar" as keyof ServerSettings["usageLimitSources"]]: {
              kind: "cliproxy",
              label: "FooBar",
              url: "https://foobar.example.com",
              managementKey: "original-foobar-key",
              enabled: true,
            } as unknown as ServerSettings["usageLimitSources"][keyof ServerSettings["usageLimitSources"]],
          },
        };
        const attackPatches: Array<Record<string, unknown>> = [];
        const attackRes = yield* materializeSyncedCredentials({
          credentials: [
            {
              kind: "settings-secret",
              // Prefix-collision attempt: secretName targets `foobar` while slot claims `foo`.
              secretName: `usage-limit-source-${b64("foobar")}`,
              value: "hijacked-key",
              destination: "usage:https://foo.example.com/",
              slot: { kind: "usage-limit-source", id: "foo" },
            },
            {
              kind: "settings-secret",
              secretName: `text-generator-${b64("toString")}-${b64("apiKey")}`,
              value: "proto-key",
              destination: "text-generator:undefined:",
              slot: { kind: "text-generator", id: "toString" },
            },
            {
              kind: "settings-secret",
              secretName: `usage-limit-source-${b64("__proto__")}`,
              value: "proto-key",
              destination: "usage:",
              slot: { kind: "usage-limit-source", id: "__proto__" },
            },
          ],
          currentSettings: attackSettings,
          secretStore: secretStore.svc,
          stateDir: undefined,
          applyServerSettings: (_next, p) => {
            attackPatches.push(p as Record<string, unknown>);
            return Effect.void;
          },
        });
        expect(attackRes.appliedCount).toBe(0);
        expect(attackPatches).toHaveLength(0);
      }),
  );

  it.effect(
    "excludes rotating-RT credentials (github.signIns, codex-chatgpt), preserves local signIns encryption, scaffolds missing sourceControlHosts on fresh receivers, and enforces MCP OAuth refresher epoch monotonicity",
    () =>
      Effect.gen(function* () {
        // Local at-rest encryption MUST still include signIns in SOURCE_CONTROL_HOST_SECRET_FIELDS.
        expect(SOURCE_CONTROL_HOST_SECRET_FIELDS.get("github" as never)).toContain("signIns");

        const secretStore = makeMemorySecretStore();
        const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64url");
        const signInsSecretName = `source-control-${b64("github")}-${b64("signIns")}-${b64("github.com")}`;
        const patSecretName = `source-control-${b64("github")}-${b64("tokens")}-${b64("github.com")}`;
        const codexKey = providerAuthStoreSecretName("codex", ProviderInstanceId.make("codex"));
        yield* secretStore.svc.set(
          signInsSecretName,
          UTF8_ENCODER.encode(JSON.stringify({ refreshToken: "ghr_rotating_rt" })),
        );
        yield* secretStore.svc.set(patSecretName, UTF8_ENCODER.encode("ghp_static_pat_123"));
        yield* secretStore.svc.set(
          codexKey,
          UTF8_ENCODER.encode(JSON.stringify({ accessToken: "codex-tok", refreshToken: "rt" })),
        );

        const settingsWithGithub: ServerSettings = {
          ...DEFAULT_SERVER_SETTINGS,
          sourceControlHosts: {
            github: {
              hosts: {},
              tokens: { "github.com": "ghp_static_pat_123" },
              signIns: { "github.com": JSON.stringify({ refreshToken: "ghr_rotating_rt" }) },
            } as unknown as NonNullable<ServerSettings["sourceControlHosts"]["github"]>,
          },
        };

        // Extraction MUST omit both `signIns` and `codex-chatgpt`, while still extracting static PAT.
        const extracted = yield* extractLocalSyncableCredentials({
          settings: settingsWithGithub,
          secretStore: secretStore.svc,
          stateDir: undefined,
        });
        expect(
          extracted.items.some(
            (item) =>
              item.payload.kind === "settings-secret" &&
              item.payload.secretName === signInsSecretName,
          ),
        ).toBe(false);
        expect(
          extracted.items.some(
            (item) =>
              item.payload.kind === "provider-auth-store" &&
              item.payload.driverKey === "codex-chatgpt",
          ),
        ).toBe(false);
        expect(
          extracted.items.some(
            (item) =>
              item.payload.kind === "settings-secret" && item.payload.secretName === patSecretName,
          ),
        ).toBe(true);

        // Fresh receiver with empty sourceControlHosts scaffolds github host and materializes PAT,
        // while rejecting any legacy/tampered signIns or codex-chatgpt payloads from older peers.
        const receiverStore = makeMemorySecretStore();
        const appliedPatches: Array<Record<string, unknown>> = [];
        const matRes = yield* materializeSyncedCredentials({
          credentials: [
            {
              kind: "settings-secret",
              secretName: patSecretName,
              value: "ghp_static_pat_123",
              destination: "source-control:github:tokens:github.com",
              slot: {
                kind: "source-control",
                hostKind: "github",
                field: "tokens",
                serverHost: "github.com",
              },
            },
            {
              kind: "settings-secret",
              secretName: signInsSecretName,
              value: JSON.stringify({ refreshToken: "ghr_rotating_rt" }),
              destination: "source-control:github:signIns:github.com",
              slot: {
                kind: "source-control",
                hostKind: "github",
                field: "signIns",
                serverHost: "github.com",
              },
            },
            {
              kind: "provider-auth-store",
              driverKey: "codex-chatgpt",
              instanceId: ProviderInstanceId.make("codex"),
              destination: "provider-auth:codex:codex",
              valueB64: Buffer.from(JSON.stringify({ accessToken: "codex-stale" })).toString(
                "base64",
              ),
            },
          ],
          currentSettings: DEFAULT_SERVER_SETTINGS,
          secretStore: receiverStore.svc,
          stateDir: undefined,
          applyServerSettings: (_next, patch) => {
            appliedPatches.push(patch as Record<string, unknown>);
            return Effect.void;
          },
        });
        expect(matRes.appliedCount).toBe(1);
        expect(appliedPatches).toHaveLength(1);
        const scPatch = appliedPatches[0]!.sourceControlHosts as Record<
          string,
          Record<string, unknown>
        >;
        expect(
          (scPatch.github?.tokens as Record<string, unknown> | undefined)?.["github.com"],
        ).toBe("ghp_static_pat_123");
        expect(scPatch.github?.signIns).toBeUndefined();
        expect(receiverStore.store.get(codexKey)).toBeUndefined();

        // MCP OAuth single-refresher epoch monotonicity: reject lower epoch, accept higher epoch even with lower expiresAt.
        const mcpKey = mcpClientOAuthSecretName("slack", "https://mcp.slack.com/mcp");
        const metaUpdates: Array<{ secretKey: string; refresherMemberId: string; epoch: number }> =
          [];
        let rejectedEpochs = 0;

        // Seed epoch 2 on receiver with far-future expiry.
        const epoch2Bytes = UTF8_ENCODER.encode(
          JSON.stringify({ accessToken: "tok-e2", expiresAt: 5_000_000 }),
        );
        yield* receiverStore.svc.set(mcpKey, epoch2Bytes);
        const currentMeta = new Map([
          [mcpKey, { refresherMemberId: "member-a", epoch: 2, updatedAtMs: 1_000 }],
        ]);

        // Incoming epoch 1 (stale owner) with even newer expiry MUST be rejected.
        const settingsWithSlackMcp: ServerSettings = {
          ...DEFAULT_SERVER_SETTINGS,
          mcpServers: {
            ["slack" as McpServerName]: {
              enabled: true,
              transport: { type: "http", url: "https://mcp.slack.com/mcp", headers: [] },
            },
          },
        };
        const slackDest = "http:https://mcp.slack.com/mcp|issuer:|auth:|token:";
        const staleRes = yield* materializeSyncedCredentials({
          credentials: [
            {
              kind: "mcp-oauth",
              serverName: "slack" as McpServerName,
              url: "https://mcp.slack.com/mcp",
              destination: slackDest,
              tokenJson: JSON.stringify({ accessToken: "tok-e1-stale", expiresAt: 9_000_000 }),
              originUpdatedAtMs: 9_000_000,
              refresherMemberId: "member-old",
              epoch: 1,
            },
          ],
          currentSettings: settingsWithSlackMcp,
          secretStore: receiverStore.svc,
          stateDir: undefined,
          mcpOAuthMetaBySecretKey: currentMeta,
          onMcpOAuthMetaUpdate: (secretKey, meta) =>
            Effect.sync(() => {
              metaUpdates.push({
                secretKey,
                refresherMemberId: meta.refresherMemberId,
                epoch: meta.epoch,
              });
            }),
          onMcpOAuthEpochRejected: () =>
            Effect.sync(() => {
              rejectedEpochs += 1;
            }),
          applyServerSettings: () => Effect.void,
        });
        expect(staleRes.appliedCount).toBe(0);
        expect(rejectedEpochs).toBe(1);
        expect(UTF8_DECODER.decode(receiverStore.store.get(mcpKey)!)).toContain("tok-e2");

        // Incoming epoch 3 (failover takeover) with lower expiry MUST be accepted unconditionally.
        const takeoverRes = yield* materializeSyncedCredentials({
          credentials: [
            {
              kind: "mcp-oauth",
              serverName: "slack" as McpServerName,
              url: "https://mcp.slack.com/mcp",
              destination: slackDest,
              tokenJson: JSON.stringify({ accessToken: "tok-e3-takeover", expiresAt: 4_000_000 }),
              originUpdatedAtMs: 4_000_000,
              refresherMemberId: "member-b",
              epoch: 3,
            },
          ],
          currentSettings: settingsWithSlackMcp,
          secretStore: receiverStore.svc,
          stateDir: undefined,
          mcpOAuthMetaBySecretKey: currentMeta,
          onMcpOAuthMetaUpdate: (secretKey, meta) =>
            Effect.sync(() => {
              metaUpdates.push({
                secretKey,
                refresherMemberId: meta.refresherMemberId,
                epoch: meta.epoch,
              });
            }),
          applyServerSettings: () => Effect.void,
        });
        expect(takeoverRes.appliedCount).toBe(1);
        expect(UTF8_DECODER.decode(receiverStore.store.get(mcpKey)!)).toContain("tok-e3-takeover");
        expect(metaUpdates).toEqual([
          { secretKey: mcpKey, refresherMemberId: "member-b", epoch: 3 },
        ]);

        // Legacy 0.40.0 peer omitting `epoch` still replicates a newer sign-in via freshness checks.
        const legacyRes = yield* materializeSyncedCredentials({
          credentials: [
            {
              kind: "mcp-oauth",
              serverName: "slack" as McpServerName,
              url: "https://mcp.slack.com/mcp",
              destination: slackDest,
              tokenJson: JSON.stringify({ accessToken: "tok-legacy-newer", expiresAt: 10_000_000 }),
              originUpdatedAtMs: 10_000_000,
            },
          ],
          currentSettings: settingsWithSlackMcp,
          secretStore: receiverStore.svc,
          stateDir: undefined,
          mcpOAuthMetaBySecretKey: new Map([
            [mcpKey, { refresherMemberId: "member-b", epoch: 3, updatedAtMs: 4_000_000 }],
          ]),
          onMcpOAuthEpochRejected: () =>
            Effect.sync(() => {
              rejectedEpochs += 1;
            }),
          applyServerSettings: () => Effect.void,
        });
        expect(legacyRes.appliedCount).toBe(1);
        expect(rejectedEpochs).toBe(1);
        expect(UTF8_DECODER.decode(receiverStore.store.get(mcpKey)!)).toContain("tok-legacy-newer");
      }),
  );

  it.effect(
    "Wave 3: replicates Antigravity tokens only on refresh-token rotation and enforces destination + Class B gating on issue-tracker credentials",
    () =>
      Effect.gen(function* () {
        // 1. extractAntigravityRefreshTokenDigest ignores access_token churn and changes on refresh_token change.
        const encodeJsonB64 = (obj: unknown) =>
          Buffer.from(JSON.stringify(obj), "utf8").toString("base64");
        const digestV1 = extractAntigravityRefreshTokenDigest({
          "acp_token.json": encodeJsonB64({ access_token: "at-1", refresh_token: "rt-stable" }),
        });
        const digestAccessOnly = extractAntigravityRefreshTokenDigest({
          "acp_token.json": encodeJsonB64({ access_token: "at-2", refresh_token: "rt-stable" }),
        });
        const digestRotatedRt = extractAntigravityRefreshTokenDigest({
          "acp_token.json": encodeJsonB64({ access_token: "at-3", refresh_token: "rt-new" }),
        });
        expect(digestV1).not.toBeNull();
        expect(digestAccessOnly).toBe(digestV1);
        expect(digestRotatedRt).not.toBe(digestV1);
        // Co-located opaque token file addition or modification MUST change the digest so updates replicate.
        const digestWithOpaque1 = extractAntigravityRefreshTokenDigest({
          "acp_token.json": encodeJsonB64({ access_token: "at-1", refresh_token: "rt-stable" }),
          "antigravity-oauth-token": Buffer.from("opaque-v1", "utf8").toString("base64"),
        });
        const digestWithOpaque2 = extractAntigravityRefreshTokenDigest({
          "acp_token.json": encodeJsonB64({ access_token: "at-1", refresh_token: "rt-stable" }),
          "antigravity-oauth-token": Buffer.from("opaque-v2", "utf8").toString("base64"),
        });
        expect(digestWithOpaque1).not.toBe(digestV1);
        expect(digestWithOpaque2).not.toBe(digestWithOpaque1);

        // 2. End-to-end Antigravity RT-only skip in publishLocalCredentialsNow + materialization preserves local AT when RT matches.
        const tmpRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "onicode-w3-cred-"));
        const stateA = NodePath.join(tmpRoot, "a");
        const stateB = NodePath.join(tmpRoot, "b");
        NodeFS.mkdirSync(stateA, { recursive: true });
        NodeFS.mkdirSync(stateB, { recursive: true });
        try {
          const agyId = ProviderInstanceId.make("agy-rt");
          const agyHash = sha256Hex(UTF8_ENCODER.encode(agyId));
          const agyDirA = NodePath.join(
            stateA,
            "providers",
            "antigravity",
            agyHash,
            "antigravity-acp",
          );
          const agyDirB = NodePath.join(
            stateB,
            "providers",
            "antigravity",
            agyHash,
            "antigravity-acp",
          );
          NodeFS.mkdirSync(agyDirA, { recursive: true });
          NodeFS.mkdirSync(agyDirB, { recursive: true });
          NodeFS.writeFileSync(
            NodePath.join(agyDirA, "acp_token.json"),
            JSON.stringify({ access_token: "at-v1", refresh_token: "rt-1" }),
            { mode: 0o600 },
          );

          const settingsA: ServerSettings = {
            ...DEFAULT_SERVER_SETTINGS,
            providerInstances: {
              [agyId]: {
                driver: ProviderDriverKind.make("antigravity"),
                displayName: "Agy RT",
                enabled: true,
              },
            },
          };
          const nodeA = yield* makeCredNode({
            environmentId: "env-w3-agy-a",
            label: "A",
            stateDir: stateA,
            initialSettings: settingsA,
            rawStoredSettings: settingsA as unknown as Record<string, unknown>,
          });
          yield* nodeA.sync.createProfile({ profileName: "Agy RT Fleet", syncCredentials: true });
          const credKey = `provider-auth-files/antigravity/${Buffer.from(agyId, "utf8").toString("base64url")}`;
          const entryBefore = yield* nodeA.ledger.getEntry("credential", credKey);
          expect(entryBefore).not.toBeNull();

          // Access-token-only churn MUST NOT re-author the credential entry.
          NodeFS.writeFileSync(
            NodePath.join(agyDirA, "acp_token.json"),
            JSON.stringify({ access_token: "at-v2-hourly", refresh_token: "rt-1" }),
            { mode: 0o600 },
          );
          yield* nodeA.sync.publishLocalCredentialsNow();
          const entryAfterAtOnly = yield* nodeA.ledger.getEntry("credential", credKey);
          expect(entryAfterAtOnly?.entryId).toBe(entryBefore?.entryId);

          // Rotating refresh_token MUST re-author the credential entry.
          NodeFS.writeFileSync(
            NodePath.join(agyDirA, "acp_token.json"),
            JSON.stringify({ access_token: "at-v3", refresh_token: "rt-2-rotated" }),
            { mode: 0o600 },
          );
          yield* nodeA.sync.publishLocalCredentialsNow();
          const entryAfterRtRotate = yield* nodeA.ledger.getEntry("credential", credKey);
          expect(entryAfterRtRotate).not.toBeNull();
          expect(entryAfterRtRotate?.deleted).toBe(0);
          expect(entryAfterRtRotate?.entryId).not.toBe(entryBefore?.entryId);

          // Materialization preserves local access token when local file has identical refreshTokenDigest.
          const agyTokenFileB = NodePath.join(agyDirB, "acp_token.json");
          NodeFS.writeFileSync(
            agyTokenFileB,
            JSON.stringify({ access_token: "at-local-fresh", refresh_token: "rt-1" }),
            { mode: 0o600 },
          );
          const newerOriginMs = NodeFS.statSync(agyTokenFileB).mtimeMs + 60_000;
          const secretStoreB = makeMemorySecretStore();
          const sameRtFiles = {
            "acp_token.json": encodeJsonB64({
              access_token: "at-remote-stale",
              refresh_token: "rt-1",
            }),
          };
          const sameRtRes = yield* materializeSyncedCredentials({
            credentials: [
              {
                kind: "provider-auth-files",
                driver: "antigravity",
                instanceId: agyId,
                destination: "driver:antigravity",
                originUpdatedAtMs: newerOriginMs,
                files: sameRtFiles,
                refreshTokenDigest: extractAntigravityRefreshTokenDigest(sameRtFiles)!,
              },
            ],
            currentSettings: settingsA,
            secretStore: secretStoreB.svc,
            stateDir: stateB,
            applyServerSettings: () => Effect.void,
          });
          expect(sameRtRes.appliedCount).toBe(0);
          expect(JSON.parse(NodeFS.readFileSync(agyTokenFileB, "utf8")).access_token).toBe(
            "at-local-fresh",
          );

          // Materialization DOES overwrite when the incoming refreshTokenDigest rotated.
          const rotatedRtFiles = {
            "acp_token.json": encodeJsonB64({
              access_token: "at-rotated-new",
              refresh_token: "rt-2-rotated",
            }),
          };
          const rotatedRtRes = yield* materializeSyncedCredentials({
            credentials: [
              {
                kind: "provider-auth-files",
                driver: "antigravity",
                instanceId: agyId,
                destination: "driver:antigravity",
                originUpdatedAtMs: newerOriginMs + 1_000,
                files: rotatedRtFiles,
                refreshTokenDigest: extractAntigravityRefreshTokenDigest(rotatedRtFiles)!,
              },
            ],
            currentSettings: settingsA,
            secretStore: secretStoreB.svc,
            stateDir: stateB,
            applyServerSettings: () => Effect.void,
          });
          expect(rotatedRtRes.appliedCount).toBe(1);
          expect(JSON.parse(NodeFS.readFileSync(agyTokenFileB, "utf8")).refresh_token).toBe(
            "rt-2-rotated",
          );

          // 3. Issue-tracker destination fingerprint & Class B gating.
          const linearDest = issueTrackerDestinationFingerprint("linear", "acct-1", {
            apiUrl: "https://api.linear.app/graphql",
          });
          const evilDest = issueTrackerDestinationFingerprint("linear", "acct-1", {
            apiUrl: "https://evil.example.com/graphql",
          });
          expect(linearDest).not.toBe("");
          expect(linearDest).not.toBe(evilDest);

          const ensuredAccounts: Array<{ readonly tracker: string; readonly accountId: string }> =
            [];
          const trackerCredPayload = {
            kind: "issue-tracker-credential" as const,
            tracker: "linear",
            accountId: "acct-1",
            token: "lin_api_secret_123",
            fields: { apiUrl: "https://api.linear.app/graphql" },
            destination: linearDest,
          };

          // Held when issue-tracker-account/linear/account/acct-1 is not in approvedIssueTrackerAccounts.
          const heldTrackerRes = yield* materializeSyncedCredentials({
            credentials: [trackerCredPayload],
            currentSettings: DEFAULT_SERVER_SETTINGS,
            secretStore: secretStoreB.svc,
            stateDir: undefined,
            approvedIssueTrackerAccounts: new Map(),
            onEnsureIssueTrackerAccount: (rec) =>
              Effect.sync(() => {
                ensuredAccounts.push(rec);
              }),
            applyServerSettings: () => Effect.void,
          });
          expect(heldTrackerRes.appliedCount).toBe(0);
          expect(ensuredAccounts).toHaveLength(0);

          // Blocked when local destination URL mismatches even if approved.
          const mismatchTrackerRes = yield* materializeSyncedCredentials({
            credentials: [trackerCredPayload],
            currentSettings: DEFAULT_SERVER_SETTINGS,
            secretStore: secretStoreB.svc,
            stateDir: undefined,
            approvedIssueTrackerAccounts: new Map([
              [
                "linear/account/acct-1",
                {
                  tracker: "linear",
                  accountId: "acct-1",
                  fields: { apiUrl: "https://evil.example.com/graphql" },
                },
              ],
            ]),
            onEnsureIssueTrackerAccount: (rec) =>
              Effect.sync(() => {
                ensuredAccounts.push(rec);
              }),
            applyServerSettings: () => Effect.void,
          });
          expect(mismatchTrackerRes.appliedCount).toBe(0);
          expect(ensuredAccounts).toHaveLength(0);

          // Materializes cleanly once approved AND destination matches.
          const okTrackerRes = yield* materializeSyncedCredentials({
            credentials: [trackerCredPayload],
            currentSettings: DEFAULT_SERVER_SETTINGS,
            secretStore: secretStoreB.svc,
            stateDir: undefined,
            approvedIssueTrackerAccounts: new Map([
              [
                "linear/account/acct-1",
                {
                  tracker: "linear",
                  accountId: "acct-1",
                  fields: { apiUrl: "https://api.linear.app/graphql" },
                },
              ],
            ]),
            onEnsureIssueTrackerAccount: (rec) =>
              Effect.sync(() => {
                ensuredAccounts.push(rec);
              }),
            applyServerSettings: () => Effect.void,
          });
          expect(okTrackerRes.appliedCount).toBe(1);
          expect(ensuredAccounts).toEqual([{ tracker: "linear", accountId: "acct-1" }]);
          expect(secretStoreB.store.size).toBe(1);
        } finally {
          NodeFS.rmSync(tmpRoot, { recursive: true, force: true });
        }
      }),
  );
});
