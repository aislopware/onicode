import * as Schema from "effect/Schema";

import { IsoDateTime, ThreadId, TrimmedNonEmptyString, TurnItemId } from "./baseSchemas.ts";

export const SecretBrokerExposure = Schema.Literals(["sealed", "placeholder_mitm", "plaintext"]);
export type SecretBrokerExposure = typeof SecretBrokerExposure.Type;

export const SecretBrokerTier = Schema.Literals(["tier_a", "tier_b"]);
export type SecretBrokerTier = typeof SecretBrokerTier.Type;

export const SecretBrokerLifetime = Schema.Literals([
  "once",
  "thread",
  "standing",
  "overnight_pass",
]);
export type SecretBrokerLifetime = typeof SecretBrokerLifetime.Type;

export const SecretBrokerMode = Schema.Literals(["managed", "isolated", "dev", "unavailable"]);
export type SecretBrokerMode = typeof SecretBrokerMode.Type;

export const SecretBrokerStatusResult = Schema.Struct({
  available: Schema.Boolean,
  mode: Schema.optionalKey(SecretBrokerMode),
  devMode: Schema.optionalKey(Schema.Boolean),
  version: Schema.optionalKey(Schema.String),
  brokerId: Schema.optionalKey(Schema.String),
  brokerEd25519Pk: Schema.optionalKey(Schema.String),
  brokerKemPk: Schema.optionalKey(Schema.String),
  proxyPort: Schema.optionalKey(Schema.Number),
  socketPath: Schema.optionalKey(Schema.String),
  upgradeRecommended: Schema.optionalKey(Schema.Boolean),
  approverAvailable: Schema.optionalKey(Schema.Boolean),
  activeLeaseCount: Schema.Number,
  overnightPassCount: Schema.Number,
  overnightPassIds: Schema.optionalKey(Schema.Array(Schema.String)),
  unattendedSuspended: Schema.Boolean,
  approverCount: Schema.Number,
  auditCount: Schema.Number,
  auditHeadHex: Schema.optionalKey(Schema.String),
  detail: Schema.optionalKey(Schema.String),
});
export type SecretBrokerStatusResult = typeof SecretBrokerStatusResult.Type;

export const SecretBrokerApproverSummary = Schema.Struct({
  apprKeyIdB64: TrimmedNonEmptyString,
  deviceLabel: Schema.String,
  lastCounter: Schema.Number,
  revoked: Schema.Boolean,
  pairedAt: Schema.Number,
});
export type SecretBrokerApproverSummary = typeof SecretBrokerApproverSummary.Type;

export const SecretBrokerApproversListResult = Schema.Struct({
  approvers: Schema.Array(SecretBrokerApproverSummary),
});
export type SecretBrokerApproversListResult = typeof SecretBrokerApproversListResult.Type;

export const SecretBrokerPairStartResult = Schema.Struct({
  pairingId: TrimmedNonEmptyString,
  uri: TrimmedNonEmptyString,
  brokerId: TrimmedNonEmptyString,
  brokerEd25519Pk: TrimmedNonEmptyString,
  brokerKemPk: TrimmedNonEmptyString,
  challengeB64: TrimmedNonEmptyString,
  expiresAt: Schema.Number,
});
export type SecretBrokerPairStartResult = typeof SecretBrokerPairStartResult.Type;

export const SecretBrokerPairSubmitInput = Schema.Struct({
  pairingId: TrimmedNonEmptyString,
  signedRegistrationB64: TrimmedNonEmptyString,
});
export type SecretBrokerPairSubmitInput = typeof SecretBrokerPairSubmitInput.Type;

export const SecretBrokerPairSubmitResult = Schema.Struct({
  pairingId: TrimmedNonEmptyString,
  apprKeyIdB64: TrimmedNonEmptyString,
  deviceLabel: Schema.String,
  status: Schema.String,
});
export type SecretBrokerPairSubmitResult = typeof SecretBrokerPairSubmitResult.Type;

export const SecretBrokerPairConfirmInput = Schema.Struct({
  pairingId: TrimmedNonEmptyString,
  sas: TrimmedNonEmptyString,
  signedAuthB64: Schema.optionalKey(TrimmedNonEmptyString),
  /** Explicit opt-in from local Desktop UI to sign `authorize_pairing` with this host's Touch ID approver. */
  authorizeLocal: Schema.optionalKey(Schema.Boolean),
});
export type SecretBrokerPairConfirmInput = typeof SecretBrokerPairConfirmInput.Type;

export const SecretBrokerPairConfirmResult = Schema.Struct({
  paired: Schema.Boolean,
  apprKeyIdB64: TrimmedNonEmptyString,
  deviceLabel: Schema.String,
});
export type SecretBrokerPairConfirmResult = typeof SecretBrokerPairConfirmResult.Type;

export const SecretBrokerPublishCatalogInput = Schema.Struct({
  signedCatalogB64: TrimmedNonEmptyString,
});
export type SecretBrokerPublishCatalogInput = typeof SecretBrokerPublishCatalogInput.Type;

export const SecretBrokerPublishCatalogResult = Schema.Struct({
  saved: Schema.Boolean,
  itemCount: Schema.Number,
});
export type SecretBrokerPublishCatalogResult = typeof SecretBrokerPublishCatalogResult.Type;

export const SecretBrokerCreateOvernightPassSignedInput = Schema.Struct({
  signedRequestB64: TrimmedNonEmptyString,
});
export type SecretBrokerCreateOvernightPassSignedInput =
  typeof SecretBrokerCreateOvernightPassSignedInput.Type;

export const SecretBrokerAdminActionSignedInput = Schema.Struct({
  signedActionB64: TrimmedNonEmptyString,
});
export type SecretBrokerAdminActionSignedInput = typeof SecretBrokerAdminActionSignedInput.Type;

export const SecretBrokerAdminActionResult = Schema.Struct({
  action: Schema.String,
  grantId: Schema.optionalKey(Schema.String),
  revoked: Schema.optionalKey(Schema.Union([Schema.Boolean, Schema.Number])),
  standingRevoked: Schema.optionalKey(Schema.Number),
  activeRevoked: Schema.optionalKey(Schema.Number),
  frozen: Schema.optionalKey(Schema.Boolean),
  cleared: Schema.optionalKey(Schema.Boolean),
  added: Schema.optionalKey(Schema.Boolean),
  removed: Schema.optionalKey(Schema.Boolean),
  unattendedSuspended: Schema.optionalKey(Schema.Boolean),
});
export type SecretBrokerAdminActionResult = typeof SecretBrokerAdminActionResult.Type;

export const SecretBrokerApproverProbeResult = Schema.Struct({
  available: Schema.Boolean,
  biometryAvailable: Schema.Boolean,
  biometryType: Schema.String,
  secureEnclave: Schema.Boolean,
  approverKeyIdB64: Schema.optionalKey(Schema.String),
  pinnedBrokerIds: Schema.Array(Schema.String),
  hasSyncedScope: Schema.Boolean,
  scopeItemCount: Schema.Number,
  serverUrl: Schema.optionalKey(Schema.String),
  lastSyncedAt: Schema.optionalKey(Schema.Number),
  detail: Schema.optionalKey(Schema.String),
});
export type SecretBrokerApproverProbeResult = typeof SecretBrokerApproverProbeResult.Type;

export const SecretBrokerApproverPairInput = Schema.Struct({
  deviceLabel: Schema.optionalKey(TrimmedNonEmptyString),
});
export type SecretBrokerApproverPairInput = typeof SecretBrokerApproverPairInput.Type;

export const SecretBrokerApproverPairResult = Schema.Struct({
  pairingId: TrimmedNonEmptyString,
  brokerIdHex: TrimmedNonEmptyString,
  /** Returned only when auto-confirmed in Managed/Dev mode; NEVER relayed for Isolated sudo confirmation. */
  pairingSas: Schema.optionalKey(TrimmedNonEmptyString),
  paired: Schema.Boolean,
  requiresSudoConfirm: Schema.Boolean,
  requiresExistingApprover: Schema.optionalKey(Schema.Boolean),
  socketPath: Schema.optionalKey(Schema.String),
  apprKeyIdB64: TrimmedNonEmptyString,
  deviceLabel: Schema.String,
});
export type SecretBrokerApproverPairResult = typeof SecretBrokerApproverPairResult.Type;

export const SecretBrokerApproverPreviewInput = Schema.Struct({
  signedDescriptorB64: TrimmedNonEmptyString,
});
export type SecretBrokerApproverPreviewInput = typeof SecretBrokerApproverPreviewInput.Type;

export const SecretBrokerApproverPreviewResult = Schema.Struct({
  descHashHex: Schema.String,
  brokerMode: Schema.String,
  compactReason: Schema.String,
  verifiedItems: Schema.Array(Schema.String),
  verifiedHosts: Schema.Array(Schema.String),
  exposureLabel: Schema.String,
  lifetimeLabel: Schema.String,
  unverifiedAgentNote: Schema.optionalKey(Schema.String),
  hasBoundItems: Schema.Boolean,
  boundCipherIds: Schema.Array(Schema.String),
});
export type SecretBrokerApproverPreviewResult = typeof SecretBrokerApproverPreviewResult.Type;

export const SecretBrokerBitwardenAuthInput = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("password"),
    email: TrimmedNonEmptyString,
    masterPassword: Schema.String,
    twoFactor: Schema.optionalKey(
      Schema.Struct({
        provider: Schema.Int,
        token: TrimmedNonEmptyString,
      }),
    ),
  }),
  Schema.Struct({
    kind: Schema.Literal("api_key"),
    email: Schema.optionalKey(TrimmedNonEmptyString),
    clientId: TrimmedNonEmptyString,
    clientSecret: Schema.String,
    masterPassword: Schema.String,
  }),
  Schema.Struct({
    kind: Schema.Literal("refresh_token"),
    email: TrimmedNonEmptyString,
    refreshToken: TrimmedNonEmptyString,
  }),
]);
export type SecretBrokerBitwardenAuthInput = typeof SecretBrokerBitwardenAuthInput.Type;

export const SecretBrokerApproverSyncInput = Schema.Struct({
  serverUrl: TrimmedNonEmptyString,
  auth: SecretBrokerBitwardenAuthInput,
  deviceName: Schema.optionalKey(TrimmedNonEmptyString),
  extraCaPem: Schema.optionalKey(Schema.String),
  publishToBroker: Schema.optionalKey(Schema.Boolean),
});
export type SecretBrokerApproverSyncInput = typeof SecretBrokerApproverSyncInput.Type;

export const SecretBrokerApproverSyncResult = Schema.Struct({
  serverUrl: Schema.String,
  syncedAt: Schema.Number,
  catalogItemCount: Schema.Number,
  warnings: Schema.Array(Schema.String),
  published: Schema.Boolean,
  publishStatus: Schema.String,
  twoFactorProviders: Schema.optionalKey(Schema.Array(Schema.Number)),
});
export type SecretBrokerApproverSyncResult = typeof SecretBrokerApproverSyncResult.Type;

export const SecretBrokerApproverApproveInput = Schema.Struct({
  threadId: ThreadId,
  turnItemId: TurnItemId,
  brokerRequestId: TrimmedNonEmptyString,
  signedDescriptorB64: TrimmedNonEmptyString,
  verdict: Schema.Literals([0, 1]),
  selectedCipherId: Schema.optionalKey(TrimmedNonEmptyString),
  selectedFieldNames: Schema.optionalKey(Schema.Array(TrimmedNonEmptyString)),
  acknowledgeChanged: Schema.optionalKey(Schema.Boolean),
});
export type SecretBrokerApproverApproveInput = typeof SecretBrokerApproverApproveInput.Type;

export const SecretBrokerApproverApproveResult = Schema.Struct({
  status: Schema.Literals(["granted", "declined"]),
  resolvedItemName: Schema.String,
  grantId: Schema.optionalKey(Schema.String),
});
export type SecretBrokerApproverApproveResult = typeof SecretBrokerApproverApproveResult.Type;

export const SecretBrokerApproverOvernightPassInput = Schema.Struct({
  maxSecs: Schema.Int.check(Schema.isBetween({ minimum: 60, maximum: 24 * 3600 })),
});
export type SecretBrokerApproverOvernightPassInput =
  typeof SecretBrokerApproverOvernightPassInput.Type;

export const SecretBrokerApproverAdminActionInput = Schema.Struct({
  action: Schema.Literals([
    "revoke_all",
    "revoke_grant",
    "revoke_approver",
    "freeze_item",
    "clear_unattended_suspension",
  ]),
  target: Schema.optionalKey(TrimmedNonEmptyString),
  useRevokeKey: Schema.optionalKey(Schema.Boolean),
});
export type SecretBrokerApproverAdminActionInput = typeof SecretBrokerApproverAdminActionInput.Type;

export const SecretBrokerGrantSummary = Schema.Struct({
  grantId: TrimmedNonEmptyString,
  itemLabel: Schema.String,
  threadId: Schema.String,
  unattended: Schema.Boolean,
  hosts: Schema.Array(Schema.String),
  fieldNames: Schema.Array(Schema.String),
  createdAt: Schema.Number,
  expiresAt: Schema.Number,
  requestsUsed: Schema.Number,
  maxRequests: Schema.Number,
});
export type SecretBrokerGrantSummary = typeof SecretBrokerGrantSummary.Type;

export const SecretBrokerGrantsListResult = Schema.Struct({
  grants: Schema.Array(SecretBrokerGrantSummary),
  available: Schema.optionalKey(Schema.Boolean),
});
export type SecretBrokerGrantsListResult = typeof SecretBrokerGrantsListResult.Type;

export const SecretBrokerCatalogItem = Schema.Struct({
  itemId: TrimmedNonEmptyString,
  name: TrimmedNonEmptyString,
  folderName: Schema.optionalKey(Schema.String),
  orgId: Schema.optionalKey(Schema.String),
  orgName: Schema.optionalKey(Schema.String),
  tier: SecretBrokerTier,
  hosts: Schema.Array(Schema.String),
  fields: Schema.Array(
    Schema.Struct({
      name: TrimmedNonEmptyString,
      secret: Schema.Boolean,
    }),
  ),
  pinned: Schema.Boolean,
  changedSincePin: Schema.optionalKey(Schema.Boolean),
});
export type SecretBrokerCatalogItem = typeof SecretBrokerCatalogItem.Type;

export const SecretBrokerCatalogSearchInput = Schema.Struct({
  query: Schema.optionalKey(Schema.String),
});
export type SecretBrokerCatalogSearchInput = typeof SecretBrokerCatalogSearchInput.Type;

export const SecretBrokerCatalogListResult = Schema.Struct({
  items: Schema.Array(SecretBrokerCatalogItem),
});
export type SecretBrokerCatalogListResult = typeof SecretBrokerCatalogListResult.Type;

export const SecretBrokerRevokeGrantInput = Schema.Struct({
  grantId: TrimmedNonEmptyString,
});
export type SecretBrokerRevokeGrantInput = typeof SecretBrokerRevokeGrantInput.Type;

export const SecretBrokerRevokeGrantResult = Schema.Struct({
  revoked: Schema.Boolean,
});
export type SecretBrokerRevokeGrantResult = typeof SecretBrokerRevokeGrantResult.Type;

export const SecretBrokerRevokeAllResult = Schema.Struct({
  revoked: Schema.Number,
  standingRevoked: Schema.Number,
});
export type SecretBrokerRevokeAllResult = typeof SecretBrokerRevokeAllResult.Type;

export const SecretBrokerCreateOvernightPassInput = Schema.Struct({
  maxSecs: Schema.Int.check(Schema.isBetween({ minimum: 300, maximum: 12 * 3600 })),
});
export type SecretBrokerCreateOvernightPassInput = typeof SecretBrokerCreateOvernightPassInput.Type;

export const SecretBrokerOvernightPassResult = Schema.Struct({
  passId: TrimmedNonEmptyString,
  expiresAt: Schema.Number,
});
export type SecretBrokerOvernightPassResult = typeof SecretBrokerOvernightPassResult.Type;

export const SecretBrokerShredOvernightPassInput = Schema.Struct({
  passId: TrimmedNonEmptyString,
});
export type SecretBrokerShredOvernightPassInput = typeof SecretBrokerShredOvernightPassInput.Type;

export const SecretBrokerShredOvernightPassResult = Schema.Struct({
  shredded: Schema.Boolean,
  revokedLeases: Schema.Number,
});
export type SecretBrokerShredOvernightPassResult = typeof SecretBrokerShredOvernightPassResult.Type;

export const DeferredSecretRequestSummary = Schema.Struct({
  requestId: TrimmedNonEmptyString,
  threadId: ThreadId,
  turnItemId: TurnItemId,
  label: TrimmedNonEmptyString,
  tier: SecretBrokerTier,
  targetHosts: Schema.Array(Schema.String),
  brokerRequestId: Schema.optionalKey(Schema.String),
  signedDescriptorB64: Schema.optionalKey(Schema.String),
  expiresAt: IsoDateTime,
  createdAt: IsoDateTime,
});
export type DeferredSecretRequestSummary = typeof DeferredSecretRequestSummary.Type;

export const DeferredSecretRequestListResult = Schema.Struct({
  items: Schema.Array(DeferredSecretRequestSummary),
});
export type DeferredSecretRequestListResult = typeof DeferredSecretRequestListResult.Type;

export class SecretBrokerRpcError extends Schema.TaggedError<SecretBrokerRpcError>()(
  "SecretBrokerRpcError",
  {
    code: Schema.String,
    detail: Schema.String,
    twoFactorProviders: Schema.optionalKey(Schema.Array(Schema.Number)),
  },
) {
  override get message(): string {
    return this.detail;
  }
}
