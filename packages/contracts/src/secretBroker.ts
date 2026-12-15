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

export const SecretBrokerStatusResult = Schema.Struct({
  available: Schema.Boolean,
  devMode: Schema.optionalKey(Schema.Boolean),
  version: Schema.optionalKey(Schema.String),
  brokerId: Schema.optionalKey(Schema.String),
  brokerEd25519Pk: Schema.optionalKey(Schema.String),
  brokerKemPk: Schema.optionalKey(Schema.String),
  proxyPort: Schema.optionalKey(Schema.Number),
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
  },
) {
  override get message(): string {
    return this.detail;
  }
}
