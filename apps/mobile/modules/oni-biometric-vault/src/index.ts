import { requireOptionalNativeModule } from "expo";

import { createBiometricVaultClient, type OniBiometricVaultNativeModule } from "./client.ts";

export {
  createBiometricVaultClient,
  parseVaultNativeError,
  type ApproveDescriptorRequest,
  type ApproveDescriptorResult,
  type BiometryProbeResult,
  type BitwardenAuthInput,
  type BrokerAdminActionKind,
  type CatalogFieldSummary,
  type CatalogItemSummary,
  type CollectionScopePin,
  type DescriptorPreviewResult,
  type FieldScopePin,
  type ItemScopePin,
  type OniBiometricVaultNativeModule,
  type PairBrokerResult,
  type ParsedVaultNativeError,
  type PinnedBrokerRecord,
  type SignAdminActionRequest,
  type SignedEnvelopeResult,
  type StickyFlagsPin,
  type SyncVaultRequest,
  type SyncVaultResult,
  type VaultCollectionSummary,
  type VaultOrgSummary,
  type VaultProbeState,
  type VerifiedDescriptorSummary,
} from "./client.ts";

const defaultClient = createBiometricVaultClient(
  requireOptionalNativeModule<OniBiometricVaultNativeModule>("OniBiometricVault"),
);

export const {
  probeBiometricVault,
  probeVaultState,
  verifyBrokerEd25519,
  pairBroker,
  unpinBroker,
  resetApproverIdentity,
  syncBitwardenVault,
  listVaultScopeItems,
  setVaultScopePins,
  previewSecretDescriptor,
  approveSecretDescriptor,
  signBrokerAdminAction,
  createBrokerOvernightPass,
} = defaultClient;
