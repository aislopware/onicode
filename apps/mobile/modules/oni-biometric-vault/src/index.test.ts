import { describe, expect, it } from "vite-plus/test";

import {
  createBiometricVaultClient,
  parseVaultNativeError,
  type ApproveDescriptorResult,
  type DescriptorPreviewResult,
  type OniBiometricVaultNativeModule,
  type PairBrokerResult,
  type SignedEnvelopeResult,
  type SyncVaultResult,
  type VaultProbeState,
} from "./client.ts";

function makeRecordingNativeModule() {
  const syncPayloads: Array<Record<string, unknown>> = [];
  const approvePayloads: Array<Record<string, unknown>> = [];
  const adminPayloads: Array<Record<string, unknown>> = [];

  const stub: OniBiometricVaultNativeModule = {
    async probeBiometry() {
      return {
        available: true,
        biometryType: "face_id",
        secureEnclave: true,
        vaultCoreLinked: true,
      };
    },
    async probeVault(): Promise<VaultProbeState> {
      return {
        version: "0.2.0",
        abiVersion: 1,
        vaultCoreLinked: true,
        available: true,
        biometryType: "face_id",
        secureEnclave: true,
        keyProtection: "secure_enclave",
        approverKeyIdB64: "key-id",
        sigPkSec1B64: "sig-pk",
        revokePkSec1B64: "rev-pk",
        pinnedBrokers: [],
        hasSyncedScope: false,
        scopeItemCount: 0,
        serverUrl: null,
        lastSyncedAt: null,
      };
    },
    async verifyBrokerEd25519() {
      return true;
    },
    async pairBroker(uri: string): Promise<PairBrokerResult> {
      return {
        brokerIdHex: uri.includes("id=1") ? "0102030405060708090a0b0c0d0e0f10" : "abcd",
        brokerEd25519PkB64: "ed-pk",
        brokerKemPkB64: "kem-pk",
        mode: "managed",
        pairingSas: "482-910",
        signedRegistrationB64: "reg-cbor",
        approverKeyIdB64: "key-id",
        sigPkSec1B64: "sig-pk",
        revokePkSec1B64: "rev-pk",
      };
    },
    async unpinBroker() {
      return true;
    },
    async resetApproverIdentity(): Promise<VaultProbeState> {
      return {
        version: "0.2.0",
        abiVersion: 1,
        vaultCoreLinked: true,
        available: true,
        biometryType: "face_id",
        secureEnclave: true,
        keyProtection: "secure_enclave",
        approverKeyIdB64: "rotated-key-id",
        sigPkSec1B64: "rotated-sig-pk",
        revokePkSec1B64: "rotated-rev-pk",
        pinnedBrokers: [],
        hasSyncedScope: false,
        scopeItemCount: 0,
        serverUrl: null,
        lastSyncedAt: null,
      };
    },
    async syncVault(requestJson: string): Promise<SyncVaultResult> {
      syncPayloads.push(JSON.parse(requestJson) as Record<string, unknown>);
      return {
        serverUrl: "https://vault.example.com",
        syncedAt: 1_797_000_000,
        catalogItems: [],
        organizations: [],
        warnings: [],
        signedCatalogPublishB64: null,
        publishStatus: "skipped",
      };
    },
    async listScopeItems() {
      return [];
    },
    async setScopePins(requestJson: string) {
      const parsed = JSON.parse(requestJson) as {
        readonly collectionPins?: Record<string, string>;
        readonly itemPins?: Record<string, unknown>;
      };
      return {
        pinsRevision: 2,
        collectionCount: Object.keys(parsed.collectionPins ?? {}).length,
        itemCount: Object.keys(parsed.itemPins ?? {}).length,
      };
    },
    async previewDescriptor(): Promise<DescriptorPreviewResult> {
      return {
        broker: {
          brokerIdHex: "abcd",
          brokerEd25519PkB64: "ed-pk",
          brokerKemPkB64: "kem-pk",
          mode: "managed",
          pairedAt: 1_797_000_000,
        },
        verified: {
          descHashHex: "11".repeat(32),
          brokerMode: "managed",
          compactReason: "Approve Cloudflare -> api.cloudflare.com",
          verifiedItems: ["Cloudflare"],
          verifiedHosts: ["api.cloudflare.com"],
          exposureLabel: "Zero-Exposure Sealed",
          lifetimeLabel: "Thread",
          unverifiedAgentNote: null,
          createdAt: 1_797_000_000,
          expiresAt: 1_797_000_900,
        },
        hasBoundItems: true,
        boundItems: [],
        anyBoundItemChanged: false,
      };
    },
    async approveDescriptor(requestJson: string): Promise<ApproveDescriptorResult> {
      approvePayloads.push(JSON.parse(requestJson) as Record<string, unknown>);
      return {
        verdict: 1,
        descHashHex: "11".repeat(32),
        signedDecisionB64: "signed-decision-cbor",
        resolvedItemName: "Cloudflare",
        resolvedFieldNames: ["password"],
        compactReason: "Approve Cloudflare -> api.cloudflare.com",
        brokerMode: "managed",
        keyProtection: "secure_enclave",
      };
    },
    async signAdminAction(requestJson: string): Promise<SignedEnvelopeResult> {
      adminPayloads.push(JSON.parse(requestJson) as Record<string, unknown>);
      return {
        brokerIdHex: "abcd",
        signedCborB64: "admin-cbor",
        counter: 3,
        keyRole: 1,
      };
    },
    async createOvernightPass(): Promise<SignedEnvelopeResult> {
      return {
        brokerIdHex: "abcd",
        signedCborB64: "pass-cbor",
        counter: 4,
        keyRole: 0,
      };
    },
  };

  return { stub, syncPayloads, approvePayloads, adminPayloads };
}

describe("oni-biometric-vault TypeScript bridge", () => {
  it("returns unavailable probe when native module is absent", async () => {
    const client = createBiometricVaultClient(null);
    await expect(client.probeBiometricVault()).resolves.toEqual({
      available: false,
      biometryType: "unavailable",
      secureEnclave: false,
      vaultCoreLinked: false,
    });
    await expect(client.probeVaultState()).rejects.toThrow("not available");
  });

  it("encodes all BitwardenAuthInput variants in Rust externally-tagged serde format", async () => {
    const { stub, syncPayloads } = makeRecordingNativeModule();
    const client = createBiometricVaultClient(stub);

    await client.syncBitwardenVault({
      serverUrl: "https://vault.example.com",
      auth: {
        kind: "password",
        email: "dev@example.com",
        masterPassword: "secret-password",
        twoFactor: { provider: 0, token: "123456" },
      },
      collectionPins: { "col-1": "TierB" },
    });

    expect(syncPayloads[0]?.auth).toEqual({
      Password: {
        email: "dev@example.com",
        master_password: "secret-password",
        two_factor: { provider: 0, token: "123456" },
      },
    });
    expect(syncPayloads[0]?.collectionPins).toEqual({ "col-1": "TierB" });

    await client.syncBitwardenVault({
      serverUrl: "https://vault.example.com",
      auth: {
        kind: "api_key",
        email: "dev@example.com",
        clientId: "user.abc",
        clientSecret: "client-sec",
        masterPassword: "mp",
      },
    });
    expect(syncPayloads[1]?.auth).toEqual({
      ApiKey: {
        email: "dev@example.com",
        client_id: "user.abc",
        client_secret: "client-sec",
        master_password: "mp",
      },
    });

    await client.syncBitwardenVault({
      serverUrl: "https://vault.example.com",
      auth: {
        kind: "api_key",
        clientId: "user.no-email",
        clientSecret: "client-sec-2",
        masterPassword: "mp2",
      },
    });
    expect(syncPayloads[2]?.auth).toEqual({
      ApiKey: {
        client_id: "user.no-email",
        client_secret: "client-sec-2",
        master_password: "mp2",
      },
    });

    await client.syncBitwardenVault({
      serverUrl: "https://vault.example.com",
      auth: {
        kind: "refresh_token",
        email: "dev@example.com",
        refreshToken: "rt_123",
      },
    });
    expect(syncPayloads[3]?.auth).toEqual({
      RefreshToken: {
        email: "dev@example.com",
        refresh_token: "rt_123",
      },
    });
  });

  it("forwards pairing, scope, preview, approval, admin, and overnight pass calls", async () => {
    const { stub, approvePayloads, adminPayloads } = makeRecordingNativeModule();
    const client = createBiometricVaultClient(stub);

    await expect(client.probeVaultState()).resolves.toMatchObject({ vaultCoreLinked: true });
    await expect(
      client.verifyBrokerEd25519({
        brokerPkB64Url: "pk",
        domainTag: "tag",
        payloadB64Url: "pay",
        sigB64Url: "sig",
      }),
    ).resolves.toBe(true);
    await expect(
      client.pairBroker({ uri: "onicode://broker-pair?id=1", deviceLabel: "Phone" }),
    ).resolves.toMatchObject({ pairingSas: "482-910" });
    await expect(client.unpinBroker("abcd")).resolves.toBe(true);
    await expect(client.resetApproverIdentity()).resolves.toMatchObject({
      approverKeyIdB64: "rotated-key-id",
      pinnedBrokers: [],
    });
    await expect(client.listVaultScopeItems()).resolves.toEqual([]);
    await expect(
      client.setVaultScopePins({ collectionPins: { c1: "TierA" } }),
    ).resolves.toMatchObject({ pinsRevision: 2, collectionCount: 1 });
    await expect(
      client.previewSecretDescriptor({ signedDescriptorB64: "desc" }),
    ).resolves.toMatchObject({ hasBoundItems: true });
    await expect(
      client.approveSecretDescriptor({ signedDescriptorB64: "desc", verdict: 1 }),
    ).resolves.toMatchObject({ signedDecisionB64: "signed-decision-cbor" });
    expect(approvePayloads[0]).toEqual({ signedDescriptorB64: "desc", verdict: 1 });
    await expect(
      client.signBrokerAdminAction({ action: "revoke_all", useRevokeKey: true }),
    ).resolves.toMatchObject({ keyRole: 1 });
    expect(adminPayloads[0]).toEqual({ action: "revoke_all", useRevokeKey: true });
    await expect(
      client.signBrokerAdminAction({ action: "remove_honey_item", targetId: "h-1" }),
    ).resolves.toMatchObject({ keyRole: 1 });
    await expect(client.createBrokerOvernightPass({ maxSecs: 3600 })).resolves.toMatchObject({
      signedCborB64: "pass-cbor",
    });
  });

  it("parses structured native error codes and twoFactorProviders metadata", () => {
    const err = Object.assign(
      new Error("Two-factor authentication required [two_factor_providers=[0,1,3]]"),
      { code: "TWO_FACTOR_REQUIRED" },
    );
    expect(parseVaultNativeError(err)).toEqual({
      code: "TWO_FACTOR_REQUIRED",
      message: "Two-factor authentication required",
      twoFactorProviders: [0, 1, 3],
    });
    expect(parseVaultNativeError(new Error("Plain error"))).toEqual({
      code: null,
      message: "Plain error",
      twoFactorProviders: null,
    });
  });
});
