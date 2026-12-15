import * as Schema from "effect/Schema";
import * as HttpServerRespondable from "effect/http/HttpServerRespondable";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import { TrimmedNonEmptyString } from "./baseSchemas.ts";

/** Client release version sent on HTTP requests and WebSocket upgrades for strict version sync. */
export const CLIENT_VERSION_HEADER = "x-oni-client-version" as const;
/** Server release version echoed on version-mismatch responses and metadata. */
export const SERVER_VERSION_HEADER = "x-oni-server-version" as const;
/** Effective minimum client version enforced by the server. */
export const MIN_CLIENT_VERSION_HEADER = "x-oni-min-client-version" as const;
/** Query parameter carrying the client version on WebSocket upgrades (browsers/RN cannot set custom WS headers reliably). */
export const CLIENT_VERSION_QUERY_PARAM = "clientVersion" as const;
/** Query parameter selecting the update-only WebSocket recovery mode when a newer client upgrades an older server. */
export const WS_UPDATE_ONLY_QUERY_PARAM = "updateOnly" as const;

const STRICT_SEMVER_PATTERN =
  /^v?\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

export const SemverVersionString = TrimmedNonEmptyString.check(
  Schema.makeFilter((value: string) => STRICT_SEMVER_PATTERN.test(value.trim()), {
    expected: "a semantic version string (for example 0.40.0)",
  }),
);
export type SemverVersionString = typeof SemverVersionString.Type;

export const VersionIncompatibleReason = Schema.Literals([
  "client_version_required",
  "client_below_min_version",
  "client_outdated",
  "server_outdated",
]);
export type VersionIncompatibleReason = typeof VersionIncompatibleReason.Type;

export const VersionOutdatedSide = Schema.Literals(["client", "server", "both"]);
export type VersionOutdatedSide = typeof VersionOutdatedSide.Type;

export const VersionUpdateAction = Schema.Literals([
  "update_client",
  "update_server",
  "update_server_manually",
]);
export type VersionUpdateAction = typeof VersionUpdateAction.Type;

export const VersionMismatchDetails = Schema.Struct({
  reason: VersionIncompatibleReason,
  outdatedSide: VersionOutdatedSide,
  action: VersionUpdateAction,
  serverVersion: TrimmedNonEmptyString,
  clientVersion: Schema.NullOr(TrimmedNonEmptyString),
  minClientVersion: TrimmedNonEmptyString,
  guidance: Schema.String,
});
export type VersionMismatchDetails = typeof VersionMismatchDetails.Type;

/**
 * Structured HTTP 426 Upgrade Required error returned whenever a client or peer link fails
 * minimum client version or strict bidirectional version-sync enforcement.
 */
export class EnvironmentVersionIncompatibleError extends Schema.TaggedError<EnvironmentVersionIncompatibleError>()(
  "EnvironmentVersionIncompatibleError",
  {
    code: Schema.Literal("version_incompatible"),
    reason: VersionIncompatibleReason,
    outdatedSide: VersionOutdatedSide,
    action: VersionUpdateAction,
    serverVersion: TrimmedNonEmptyString,
    clientVersion: Schema.NullOr(Schema.String),
    minClientVersion: TrimmedNonEmptyString,
    orchestrationProtocolVersion: Schema.Int,
    guidance: Schema.String,
    traceId: TrimmedNonEmptyString,
  },
  { httpApiStatus: 426 },
) {
  [HttpServerRespondable.symbol]() {
    return HttpServerResponse.schemaJson(EnvironmentVersionIncompatibleError)(this, {
      status: 426,
      headers: {
        [SERVER_VERSION_HEADER]: this.serverVersion,
        [MIN_CLIENT_VERSION_HEADER]: this.minClientVersion,
      },
    });
  }

  override get message(): string {
    return this.guidance;
  }
}

export const isEnvironmentVersionIncompatibleError = Schema.is(EnvironmentVersionIncompatibleError);
