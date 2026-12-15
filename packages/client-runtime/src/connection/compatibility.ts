import { msg } from "gt-i18n";
import { translatableDetail } from "../errors/translatable.ts";
import {
  CLIENT_VERSION_QUERY_PARAM,
  ORCHESTRATION_PROTOCOL_QUERY_PARAM,
  ORCHESTRATION_PROTOCOL_VERSION,
  WS_UPDATE_ONLY_QUERY_PARAM,
  type ExecutionEnvironmentDescriptor,
  type VersionMismatchDetails,
} from "@onicode/contracts";
import { compareSemverVersions } from "@onicode/shared/semver";
import { evaluateVersionCompatibility, normalizeStrictSemver } from "@onicode/shared/versionSync";

import { ConnectionBlockedError } from "./model.ts";

function canSelfUpdate(descriptor: ExecutionEnvironmentDescriptor): boolean {
  const { serverSelfUpdate, desktopAppUpdate } = descriptor.capabilities;
  return (
    serverSelfUpdate !== undefined &&
    (serverSelfUpdate !== "desktop-managed" || desktopAppUpdate === true)
  );
}

export function localizedVersionMismatchDetail(host: string, mismatch: VersionMismatchDetails) {
  switch (mismatch.reason) {
    case "client_version_required":
      return translatableDetail(
        msg`${{ host }} requires Onicode ${{ minVersion: mismatch.minClientVersion }} or newer. Update Onicode to connect.`,
      );
    case "client_below_min_version":
      return mismatch.outdatedSide === "both"
        ? translatableDetail(
            msg`Onicode ${{ minVersion: mismatch.minClientVersion }} or newer is required. Update both this app (${{ clientVersion: mismatch.clientVersion ?? "unknown" }}) and ${{ host }} (${{ serverVersion: mismatch.serverVersion }}).`,
          )
        : translatableDetail(
            msg`This app (${{ clientVersion: mismatch.clientVersion ?? "unknown" }}) is below the minimum version (${{ minVersion: mismatch.minClientVersion }}) required by ${{ host }}. Update Onicode to continue.`,
          );
    case "client_outdated":
      return translatableDetail(
        msg`This app (${{ clientVersion: mismatch.clientVersion ?? "unknown" }}) is older than ${{ host }} (${{ serverVersion: mismatch.serverVersion }}). Update Onicode to ${{ serverVersion: mismatch.serverVersion }} to connect.`,
      );
    case "server_outdated":
      return mismatch.action === "update_server"
        ? translatableDetail(
            msg`${{ host }} (${{ serverVersion: mismatch.serverVersion }}) is older than this app (${{ clientVersion: mismatch.clientVersion ?? "unknown" }}). Update Onicode on ${{ host }} to connect.`,
          )
        : translatableDetail(
            msg`${{ host }} (${{ serverVersion: mismatch.serverVersion }}) is older than this app (${{ clientVersion: mismatch.clientVersion ?? "unknown" }}). Run \`onicode update\` on ${{ host }} to update it.`,
          );
  }
}

/**
 * Checks both strict bidirectional version parity (`clientVersion` vs `serverVersion` and
 * `minClientVersion`) and `orchestrationProtocolVersion` against a probed server descriptor.
 */
export function environmentCompatibilityError(
  descriptor: ExecutionEnvironmentDescriptor,
  clientVersion: string,
  options?: {
    /** Exempts the desktop primary embedded backend from a feed floor above its own version while keeping exact parity. */
    readonly ignoreMinClientFloor?: boolean;
  },
): ConnectionBlockedError | null {
  const selfUpdatable = canSelfUpdate(descriptor);
  if (descriptor.allowVersionMismatch !== true) {
    const normalizedServer = normalizeStrictSemver(descriptor.serverVersion);
    const normalizedDescriptorMin = normalizeStrictSemver(descriptor.minClientVersion);
    // Only pass configuredMinClientVersion when the server's minimum strictly exceeds its own
    // version (e.g., an active Force Update floor); otherwise serverVersion already establishes parity.
    const configuredMin =
      options?.ignoreMinClientFloor !== true &&
      normalizedDescriptorMin !== null &&
      normalizedServer !== null &&
      compareSemverVersions(normalizedDescriptorMin, normalizedServer) > 0
        ? normalizedDescriptorMin
        : undefined;
    const evaluation = evaluateVersionCompatibility({
      serverVersion: descriptor.serverVersion,
      clientVersion,
      configuredMinClientVersion: configuredMin,
      mode: "normal",
      serverCanSelfUpdate: selfUpdatable,
    });
    if (!evaluation.compatible) {
      const versionMismatch: VersionMismatchDetails = {
        reason: evaluation.reason,
        outdatedSide: evaluation.outdatedSide,
        action: evaluation.action,
        serverVersion: evaluation.serverVersion,
        clientVersion: evaluation.clientVersion,
        minClientVersion: evaluation.minClientVersion,
        guidance: evaluation.guidance,
      };
      return new ConnectionBlockedError({
        reason: "unsupported",
        ...localizedVersionMismatchDetail(descriptor.label, versionMismatch),
        hop: evaluation.outdatedSide === "server" ? "server" : "device",
        ...(evaluation.action === "update_server" ? { serverUpdateRequired: true } : {}),
        versionMismatch,
      });
    }
  }

  return orchestrationProtocolCompatibilityError(descriptor, clientVersion);
}

export function orchestrationProtocolCompatibilityError(
  descriptor: ExecutionEnvironmentDescriptor,
  clientVersion?: string,
): ConnectionBlockedError | null {
  // Servers shipped before negotiation use the original wire protocol.
  const serverProtocolVersion = descriptor.orchestrationProtocolVersion ?? 1;
  if (serverProtocolVersion === ORCHESTRATION_PROTOCOL_VERSION) {
    return null;
  }
  const normalizedClient = normalizeStrictSemver(clientVersion);
  const selfUpdatable = canSelfUpdate(descriptor);
  if (serverProtocolVersion > ORCHESTRATION_PROTOCOL_VERSION) {
    const versionMismatch: VersionMismatchDetails = {
      reason: "client_outdated",
      outdatedSide: "client",
      action: "update_client",
      serverVersion: descriptor.serverVersion,
      clientVersion: normalizedClient,
      minClientVersion: descriptor.minClientVersion ?? descriptor.serverVersion,
      guidance: `This client is not supported by ${descriptor.label}. Update Onicode to connect.`,
    };
    return new ConnectionBlockedError({
      reason: "unsupported",
      ...translatableDetail(
        msg`This client is not supported by this server. Update your app or use a compatible release to connect to ${{ host: descriptor.label }}.`,
      ),
      hop: "device",
      versionMismatch,
    });
  }
  const versionMismatch: VersionMismatchDetails = {
    reason: "server_outdated",
    outdatedSide: "server",
    action: selfUpdatable ? "update_server" : "update_server_manually",
    serverVersion: descriptor.serverVersion,
    clientVersion: normalizedClient,
    minClientVersion: descriptor.minClientVersion ?? descriptor.serverVersion,
    guidance: `This client requires a newer server. Update Onicode on ${descriptor.label} to connect.`,
  };
  return new ConnectionBlockedError({
    reason: "unsupported",
    ...translatableDetail(
      msg`This client requires a newer server. Update Onicode on ${{ host: descriptor.label }} to connect.`,
    ),
    hop: "server",
    ...(selfUpdatable ? { serverUpdateRequired: true } : {}),
    versionMismatch,
  });
}

export function appendOrchestrationProtocol(
  socketUrl: string,
  options?: {
    readonly clientVersion?: string;
    readonly updateOnly?: boolean;
  },
): string {
  const url = new URL(socketUrl);
  url.searchParams.set(ORCHESTRATION_PROTOCOL_QUERY_PARAM, String(ORCHESTRATION_PROTOCOL_VERSION));
  if (options?.clientVersion !== undefined && options.clientVersion.trim().length > 0) {
    url.searchParams.set(CLIENT_VERSION_QUERY_PARAM, options.clientVersion.trim());
  }
  if (options?.updateOnly === true) {
    url.searchParams.set(WS_UPDATE_ONLY_QUERY_PARAM, "1");
  }
  return url.toString();
}
