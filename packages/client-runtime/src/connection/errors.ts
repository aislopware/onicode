import type {
  EnvironmentAuthInvalidError,
  EnvironmentVersionIncompatibleError,
} from "@onicode/contracts";
import { msg } from "gt-i18n";
import type { RemoteEnvironmentAuthError } from "../authorization/remote.ts";
import { detailFromError, translatableDetail } from "../errors/translatable.ts";
import { localizedVersionMismatchDetail } from "./compatibility.ts";
import {
  ConnectionBlockedError,
  type ConnectionAttemptError,
  ConnectionTransientError,
} from "./model.ts";

export function profileMissingError(connectionId: string): ConnectionBlockedError {
  return new ConnectionBlockedError({
    reason: "configuration",
    ...translatableDetail(msg`Connection profile ${{ connectionId }} is unavailable.`),
    hop: "device",
  });
}

export function credentialMissingError(connectionId: string): ConnectionBlockedError {
  return new ConnectionBlockedError({
    reason: "authentication",
    ...translatableDetail(msg`Connection credential ${{ connectionId }} is unavailable.`),
    hop: "device",
  });
}

/** The host itself answered and refused this device's credential, which pairing again fixes. */
export function isHostCredentialRefusal(error: ConnectionAttemptError): boolean {
  return (
    error._tag === "ConnectionBlockedError" &&
    error.hop === "server" &&
    (error.reason === "authentication" || error.reason === "permission")
  );
}

export function environmentMismatchError(): ConnectionBlockedError {
  return new ConnectionBlockedError({
    reason: "configuration",
    ...translatableDetail(msg("A different Onicode install answers at this address.")),
    hop: "server",
    environmentMismatch: true,
  });
}

function mapEnvironmentAuthInvalidError(
  error: EnvironmentAuthInvalidError,
): ConnectionBlockedError {
  if (error.reason === "tailnet_identity_refused") {
    return new ConnectionBlockedError({
      reason: "authentication",
      ...translatableDetail(
        msg(
          "That machine does not sign in this device from the tailnet. Pair it with a code from that machine instead.",
        ),
      ),
      traceId: error.traceId,
      hop: "server",
    });
  }
  if (error.reason === "missing_credential") {
    return new ConnectionBlockedError({
      reason: "authentication",
      ...translatableDetail(msg("The environment did not receive credentials for this request.")),
      traceId: error.traceId,
      hop: "server",
      failureCause: "missing_credential",
    });
  }
  if (error.credentialFailureReason === "session_expired") {
    return new ConnectionBlockedError({
      reason: "authentication",
      ...translatableDetail(msg("The environment session has expired.")),
      traceId: error.traceId,
      hop: "server",
      failureCause: "session_expired",
    });
  }
  if (error.credentialFailureReason === "session_revoked") {
    return new ConnectionBlockedError({
      reason: "authentication",
      ...translatableDetail(msg("The environment session was revoked.")),
      traceId: error.traceId,
      hop: "server",
      failureCause: "session_revoked",
    });
  }
  return new ConnectionBlockedError({
    reason: "authentication",
    ...translatableDetail(msg("The environment credential is invalid.")),
    traceId: error.traceId,
    hop: "server",
  });
}
function mapVersionIncompatibleError(
  error: EnvironmentVersionIncompatibleError,
): ConnectionBlockedError {
  const versionMismatch = {
    reason: error.reason,
    outdatedSide: error.outdatedSide,
    action: error.action,
    serverVersion: error.serverVersion,
    clientVersion: error.clientVersion,
    minClientVersion: error.minClientVersion,
    guidance: error.guidance,
  } as const;
  return new ConnectionBlockedError({
    reason: "unsupported",
    ...localizedVersionMismatchDetail("this server", versionMismatch),
    traceId: error.traceId,
    hop: error.outdatedSide === "server" ? "server" : "device",
    ...(error.action === "update_server" ? { serverUpdateRequired: true } : {}),
    versionMismatch,
  });
}

export function mapRemoteEnvironmentError(
  error: RemoteEnvironmentAuthError,
): ConnectionAttemptError {
  switch (error._tag) {
    case "EnvironmentVersionIncompatibleError":
      return mapVersionIncompatibleError(error);
    case "EnvironmentAuthInvalidError":
      return mapEnvironmentAuthInvalidError(error);
    case "EnvironmentScopeRequiredError":
    case "EnvironmentOperationForbiddenError":
      return new ConnectionBlockedError({
        reason: "permission",
        ...translatableDetail(
          msg("The environment credential does not grant the required access."),
        ),
        traceId: error.traceId,
        hop: "server",
      });
    case "EnvironmentRequestInvalidError":
      return new ConnectionBlockedError({
        reason: "configuration",
        ...translatableDetail(msg("The environment rejected the authentication request.")),
        traceId: error.traceId,
        hop: "server",
      });
    case "EnvironmentResourceNotFoundError":
      return new ConnectionBlockedError({
        reason: "configuration",
        ...translatableDetail(msg("The environment endpoint could not be found.")),
        traceId: error.traceId,
        hop: "server",
      });
    case "RemoteEnvironmentAuthTimeoutError":
      return new ConnectionTransientError({
        reason: "timeout",
        ...detailFromError(error),
        hop: "server",
      });
    case "RemoteEnvironmentAuthFetchError":
      return new ConnectionTransientError({
        reason: "network",
        ...detailFromError(error),
        hop: "server",
      });
    case "EnvironmentInternalError":
      return new ConnectionTransientError({
        reason: "remote-unavailable",
        ...translatableDetail(msg("The environment could not authorize the connection.")),
        traceId: error.traceId,
        hop: "server",
      });
    case "RemoteEnvironmentAuthInvalidJsonError":
    case "RemoteEnvironmentAuthUndeclaredStatusError":
      return new ConnectionTransientError({
        reason: "remote-unavailable",
        ...detailFromError(error),
        hop: "server",
      });
    case "RemoteEnvironmentAuthVoucherRejectedError":
      return new ConnectionBlockedError({
        reason:
          error.status === 401
            ? "authentication"
            : error.status === 403
              ? "permission"
              : "configuration",
        detail: error.message,
        hop: "server",
      });
  }
}
