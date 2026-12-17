export interface BiometryProbeResult {
  readonly available: boolean;
  readonly biometryType: "face_id" | "touch_id" | "optic_id" | "biometric_strong" | "unavailable";
  readonly secureEnclave: boolean;
  readonly vaultCoreLinked: boolean;
}

export interface PinnedBrokerRecord {
  readonly brokerIdHex: string;
  readonly brokerEd25519PkB64: string;
  readonly brokerKemPkB64: string;
  readonly mode: string;
  readonly pairedAt: number;
}

export interface VaultProbeState {
  readonly version: string;
  readonly abiVersion: number;
  readonly vaultCoreLinked: boolean;
  readonly available: boolean;
  readonly biometryType: BiometryProbeResult["biometryType"];
  readonly secureEnclave: boolean;
  readonly keyProtection: string | null;
  readonly approverKeyIdB64: string | null;
  readonly sigPkSec1B64: string | null;
  readonly revokePkSec1B64: string | null;
  readonly pinnedBrokers: ReadonlyArray<PinnedBrokerRecord>;
  readonly hasSyncedScope: boolean;
  readonly scopeItemCount: number;
  readonly serverUrl: string | null;
  readonly lastSyncedAt: number | null;
}

export interface PairBrokerResult {
  readonly brokerIdHex: string;
  readonly brokerEd25519PkB64: string;
  readonly brokerKemPkB64: string;
  readonly mode: string;
  readonly pairingSas: string;
  readonly signedRegistrationB64: string;
  readonly approverKeyIdB64: string;
  readonly sigPkSec1B64: string;
  readonly revokePkSec1B64: string;
}

export interface CatalogFieldSummary {
  readonly name: string;
  readonly secret: boolean;
  readonly kind: number;
}

export interface CatalogItemSummary {
  readonly itemId: string;
  readonly name: string;
  readonly folderName?: string | null;
  readonly orgId?: string | null;
  readonly orgName?: string | null;
  readonly tier: "tier_a" | "tier_b" | string;
  readonly hosts: ReadonlyArray<string>;
  readonly fields: ReadonlyArray<CatalogFieldSummary>;
  readonly pinned: boolean;
  readonly changedSincePin: boolean;
}

export interface VaultCollectionSummary {
  readonly collectionId: string;
  readonly orgId: string;
  readonly name: string;
  readonly hidePasswords: boolean;
}

export interface VaultOrgSummary {
  readonly orgId: string;
  readonly name: string;
  readonly keyCommitHex: string;
  readonly collections: ReadonlyArray<VaultCollectionSummary>;
}

export type CollectionScopePin = "Excluded" | "TierA" | "TierB";

export interface FieldScopePin {
  readonly field_ref: string;
  readonly ct_hash_hex: string;
  readonly env_name?: string | null;
}

export interface StickyFlagsPin {
  readonly reprompt: boolean;
  readonly hide_passwords: boolean;
  readonly deleted: boolean;
  readonly frozen: boolean;
}

export interface ItemScopePin {
  readonly cipher_id: string;
  readonly org_id?: string | null;
  readonly pinned_tier: "TierA" | "TierB";
  readonly field_pins: ReadonlyArray<FieldScopePin>;
  readonly item_key_commit_hex?: string | null;
  readonly host_pins: ReadonlyArray<string>;
  readonly auth_template?: string | null;
  readonly flags_seen: StickyFlagsPin;
}

export type BitwardenAuthInput =
  | {
      readonly kind: "password";
      readonly email: string;
      readonly masterPassword: string;
      readonly twoFactor?: { readonly provider: number; readonly token: string } | null;
    }
  | {
      readonly kind: "api_key";
      readonly email?: string;
      readonly clientId: string;
      readonly clientSecret: string;
      readonly masterPassword: string;
    }
  | {
      readonly kind: "refresh_token";
      readonly email: string;
      readonly refreshToken: string;
    };

export interface SyncVaultRequest {
  readonly serverUrl: string;
  readonly auth: BitwardenAuthInput;
  readonly deviceName?: string;
  readonly collectionPins?: Readonly<Record<string, CollectionScopePin>>;
  readonly itemPins?: Readonly<Record<string, ItemScopePin>>;
  readonly extraCaPem?: string;
  readonly publishToBrokerIdHex?: string;
}

export interface SyncVaultResult {
  readonly serverUrl: string;
  readonly syncedAt: number;
  readonly catalogItems: ReadonlyArray<CatalogItemSummary>;
  readonly organizations: ReadonlyArray<VaultOrgSummary>;
  readonly warnings: ReadonlyArray<string>;
  readonly signedCatalogPublishB64: string | null;
  readonly publishStatus: "published" | "cancelled" | "failed" | "skipped" | string;
}

export interface VerifiedDescriptorSummary {
  readonly descHashHex: string;
  readonly brokerMode: string;
  readonly compactReason: string;
  readonly verifiedItems: ReadonlyArray<string>;
  readonly verifiedHosts: ReadonlyArray<string>;
  readonly exposureLabel: string;
  readonly lifetimeLabel: string;
  readonly unverifiedAgentNote?: string | null;
  readonly createdAt: number;
  readonly expiresAt: number;
}

export interface DescriptorPreviewResult {
  readonly broker: PinnedBrokerRecord;
  readonly verified: VerifiedDescriptorSummary;
  readonly hasBoundItems: boolean;
  readonly boundItems: ReadonlyArray<CatalogItemSummary>;
  readonly anyBoundItemChanged: boolean;
}

export interface ApproveDescriptorRequest {
  readonly brokerIdHex?: string;
  readonly signedDescriptorB64: string;
  readonly verdict: 0 | 1;
  readonly selectedCipherId?: string;
  readonly selectedFieldNames?: ReadonlyArray<string>;
  readonly acknowledgeChanged?: boolean;
}

export interface ApproveDescriptorResult {
  readonly verdict: 0 | 1;
  readonly descHashHex: string;
  readonly signedDecisionB64: string;
  readonly resolvedItemName: string;
  readonly resolvedFieldNames: ReadonlyArray<string>;
  readonly compactReason: string;
  readonly brokerMode: string;
  readonly keyProtection: string;
}

export type BrokerAdminActionKind =
  | "revoke_all"
  | "revoke_grant"
  | "freeze_item"
  | "clear_unattended_suspension"
  | "authorize_pairing"
  | "revoke_approver"
  | "add_honey_item"
  | "remove_honey_item";

export interface SignAdminActionRequest {
  readonly brokerIdHex?: string;
  readonly action: BrokerAdminActionKind;
  readonly targetId?: string;
  readonly useRevokeKey?: boolean;
}

export interface SignedEnvelopeResult {
  readonly brokerIdHex: string;
  readonly signedCborB64: string;
  readonly counter: number;
  readonly keyRole: number;
}

export interface OniBiometricVaultNativeModule {
  probeBiometry(): Promise<BiometryProbeResult>;
  probeVault(): Promise<VaultProbeState>;
  verifyBrokerEd25519(
    brokerPkB64Url: string,
    domainTag: string,
    payloadB64Url: string,
    sigB64Url: string,
  ): Promise<boolean>;
  pairBroker(uri: string, deviceLabel?: string | null): Promise<PairBrokerResult>;
  unpinBroker(brokerIdHex: string): Promise<boolean>;
  resetApproverIdentity(): Promise<VaultProbeState>;
  syncVault(requestJson: string): Promise<SyncVaultResult>;
  listScopeItems(): Promise<ReadonlyArray<CatalogItemSummary>>;
  setScopePins(requestJson: string): Promise<{
    readonly pinsRevision: number;
    readonly collectionCount: number;
    readonly itemCount: number;
  }>;
  previewDescriptor(
    brokerIdHex: string | null,
    signedDescriptorB64: string,
    selectedCipherId: string | null,
  ): Promise<DescriptorPreviewResult>;
  approveDescriptor(requestJson: string): Promise<ApproveDescriptorResult>;
  signAdminAction(requestJson: string): Promise<SignedEnvelopeResult>;
  createOvernightPass(brokerIdHex: string | null, maxSecs: number): Promise<SignedEnvelopeResult>;
}

export interface ParsedVaultNativeError {
  readonly code: string | null;
  readonly message: string;
  readonly twoFactorProviders: ReadonlyArray<number> | null;
}

const TWO_FACTOR_SUFFIX_RE = /\s*\[two_factor_providers=\[([0-9,\s]*)\]\]\s*$/;

export function parseVaultNativeError(error: unknown): ParsedVaultNativeError {
  const code =
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof (error as { readonly code?: unknown }).code === "string"
      ? (error as { readonly code: string }).code
      : null;
  const rawMessage = error instanceof Error ? error.message : String(error);
  const match = TWO_FACTOR_SUFFIX_RE.exec(rawMessage);
  if (!match) {
    return { code, message: rawMessage, twoFactorProviders: null };
  }
  const providers = (match[1] ?? "")
    .split(",")
    .map((part) => Number.parseInt(part.trim(), 10))
    .filter((num) => Number.isFinite(num));
  return {
    code,
    message: rawMessage.slice(0, match.index).trim(),
    twoFactorProviders: providers.length > 0 ? providers : null,
  };
}

function normalizeProbeState(raw: VaultProbeState): VaultProbeState {
  return {
    ...raw,
    keyProtection: raw.keyProtection ?? null,
    approverKeyIdB64: raw.approverKeyIdB64 ?? null,
    sigPkSec1B64: raw.sigPkSec1B64 ?? null,
    revokePkSec1B64: raw.revokePkSec1B64 ?? null,
    serverUrl: raw.serverUrl ?? null,
    lastSyncedAt: raw.lastSyncedAt ?? null,
  };
}

function encodeAuthPayload(auth: BitwardenAuthInput): Record<string, unknown> {
  switch (auth.kind) {
    case "password":
      return {
        Password: {
          email: auth.email,
          master_password: auth.masterPassword,
          two_factor: auth.twoFactor
            ? { provider: auth.twoFactor.provider, token: auth.twoFactor.token }
            : null,
        },
      };
    case "api_key": {
      const trimmedEmail = auth.email?.trim();
      return {
        ApiKey: {
          ...(trimmedEmail ? { email: trimmedEmail } : {}),
          client_id: auth.clientId,
          client_secret: auth.clientSecret,
          master_password: auth.masterPassword,
        },
      };
    }
    case "refresh_token":
      return {
        RefreshToken: {
          email: auth.email,
          refresh_token: auth.refreshToken,
        },
      };
  }
}

export function createBiometricVaultClient(nativeModule: OniBiometricVaultNativeModule | null) {
  function requireNative(): OniBiometricVaultNativeModule {
    if (!nativeModule) {
      throw new Error("OniBiometricVault native module is not available in this build.");
    }
    return nativeModule;
  }

  return {
    async probeBiometricVault(): Promise<BiometryProbeResult> {
      if (!nativeModule) {
        return {
          available: false,
          biometryType: "unavailable",
          secureEnclave: false,
          vaultCoreLinked: false,
        };
      }
      return nativeModule.probeBiometry();
    },

    async probeVaultState(): Promise<VaultProbeState> {
      return normalizeProbeState(await requireNative().probeVault());
    },

    async verifyBrokerEd25519(input: {
      readonly brokerPkB64Url: string;
      readonly domainTag: string;
      readonly payloadB64Url: string;
      readonly sigB64Url: string;
    }): Promise<boolean> {
      return requireNative().verifyBrokerEd25519(
        input.brokerPkB64Url,
        input.domainTag,
        input.payloadB64Url,
        input.sigB64Url,
      );
    },

    async pairBroker(input: {
      readonly uri: string;
      readonly deviceLabel?: string;
    }): Promise<PairBrokerResult> {
      return requireNative().pairBroker(input.uri, input.deviceLabel ?? null);
    },

    async unpinBroker(brokerIdHex: string): Promise<boolean> {
      return requireNative().unpinBroker(brokerIdHex);
    },

    async resetApproverIdentity(): Promise<VaultProbeState> {
      return normalizeProbeState(await requireNative().resetApproverIdentity());
    },

    async syncBitwardenVault(input: SyncVaultRequest): Promise<SyncVaultResult> {
      const wire = {
        serverUrl: input.serverUrl,
        auth: encodeAuthPayload(input.auth),
        ...(input.deviceName !== undefined ? { deviceName: input.deviceName } : {}),
        ...(input.collectionPins !== undefined ? { collectionPins: input.collectionPins } : {}),
        ...(input.itemPins !== undefined ? { itemPins: input.itemPins } : {}),
        ...(input.extraCaPem !== undefined ? { extraCaPem: input.extraCaPem } : {}),
        ...(input.publishToBrokerIdHex !== undefined
          ? { publishToBrokerIdHex: input.publishToBrokerIdHex }
          : {}),
      };
      const res = await requireNative().syncVault(JSON.stringify(wire));
      return {
        ...res,
        signedCatalogPublishB64: res.signedCatalogPublishB64 ?? null,
      };
    },

    async listVaultScopeItems(): Promise<ReadonlyArray<CatalogItemSummary>> {
      return requireNative().listScopeItems();
    },

    async setVaultScopePins(input: {
      readonly collectionPins?: Readonly<Record<string, CollectionScopePin>>;
      readonly itemPins?: Readonly<Record<string, ItemScopePin>>;
    }): Promise<{
      readonly pinsRevision: number;
      readonly collectionCount: number;
      readonly itemCount: number;
    }> {
      return requireNative().setScopePins(JSON.stringify(input));
    },

    async previewSecretDescriptor(input: {
      readonly brokerIdHex?: string;
      readonly signedDescriptorB64: string;
      readonly selectedCipherId?: string;
    }): Promise<DescriptorPreviewResult> {
      return requireNative().previewDescriptor(
        input.brokerIdHex ?? null,
        input.signedDescriptorB64,
        input.selectedCipherId ?? null,
      );
    },

    async approveSecretDescriptor(
      input: ApproveDescriptorRequest,
    ): Promise<ApproveDescriptorResult> {
      return requireNative().approveDescriptor(JSON.stringify(input));
    },

    async signBrokerAdminAction(input: SignAdminActionRequest): Promise<SignedEnvelopeResult> {
      return requireNative().signAdminAction(JSON.stringify(input));
    },

    async createBrokerOvernightPass(input: {
      readonly brokerIdHex?: string;
      readonly maxSecs: number;
    }): Promise<SignedEnvelopeResult> {
      return requireNative().createOvernightPass(input.brokerIdHex ?? null, input.maxSecs);
    },
  };
}
