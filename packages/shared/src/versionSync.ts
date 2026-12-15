import { compareSemverVersions, parseSemver } from "./semver.ts";

const STRICT_SEMVER_PATTERN =
  /^v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?)$/;

export type VersionCheckMode = "normal" | "update-only";

export type VersionIncompatibleReason =
  | "client_version_required"
  | "client_below_min_version"
  | "client_outdated"
  | "server_outdated";

export type VersionOutdatedSide = "client" | "server" | "both";

export type VersionUpdateAction = "update_client" | "update_server" | "update_server_manually";

export type PeerVersionIncompatibleReason =
  | "peer_version_required"
  | "peer_below_min_version"
  | "local_below_min_version"
  | "peer_outdated"
  | "local_outdated";

export type PeerVersionOutdatedSide = "peer" | "local" | "both";

/** Normalize a strict `major.minor.patch[-prerelease][+build]` version string, stripping a leading `v`. */
export function normalizeStrictSemver(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  const match = STRICT_SEMVER_PATTERN.exec(trimmed);
  if (!match?.[1]) return null;
  return parseSemver(match[1]) === null ? null : match[1];
}

/**
 * True for unversioned local/development builds (`0.0.0`, `0.0.0-*`, or prerelease identifiers
 * starting with `dev`, such as `0.40.0-dev.1`).
 */
export function isDevVersion(value: string | null | undefined): boolean {
  const normalized = normalizeStrictSemver(value);
  if (normalized === null) return false;
  const parsed = parseSemver(normalized);
  if (parsed === null) return false;
  if (parsed.major === 0 && parsed.minor === 0 && parsed.patch === 0) {
    return true;
  }
  return parsed.prerelease.some((segment) => /^dev(?:$|-)/i.test(segment));
}

/** Returns the highest valid semver among `versions`, or `fallback` when none are valid. */
export function maxSemverVersion(
  versions: ReadonlyArray<string | null | undefined>,
  fallback: string,
): string {
  let highest: string | null = null;
  for (const raw of versions) {
    const normalized = normalizeStrictSemver(raw);
    if (normalized === null) continue;
    if (highest === null || compareSemverVersions(normalized, highest) > 0) {
      highest = normalized;
    }
  }
  return highest ?? fallback;
}

/** Effective minimum client version enforced by a server: at least `serverVersion`, raised by any configured minimums. */
export function resolveEffectiveMinClientVersion(
  serverVersion: string,
  configuredMinimums: ReadonlyArray<string | null | undefined> = [],
): string {
  const normalizedServer = normalizeStrictSemver(serverVersion) ?? serverVersion.trim();
  return maxSemverVersion([normalizedServer, ...configuredMinimums], normalizedServer);
}

const MIN_SUPPORTED_VERSION_PREFIX = "minimumSupportedVersion:";

/** Reads `minimumSupportedVersion` from an electron-updater / better-update YAML feed. */
export function parseMinimumSupportedVersion(body: string | null | undefined): string | null {
  if (typeof body !== "string" || body.length === 0) return null;
  for (const rawLine of body.split(/\r?\n/u)) {
    if (!rawLine.startsWith(MIN_SUPPORTED_VERSION_PREFIX)) continue;
    let value = rawLine.slice(MIN_SUPPORTED_VERSION_PREFIX.length);
    const commentIndex = value.indexOf("#");
    if (commentIndex >= 0) {
      value = value.slice(0, commentIndex);
    }
    value = value.trim();
    if (
      value.length >= 2 &&
      ((value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'")))
    ) {
      value = value.slice(1, -1).trim();
    }
    return normalizeStrictSemver(value);
  }
  return null;
}

export interface EvaluateVersionCompatibilityInput {
  readonly serverVersion: string;
  readonly clientVersion: string | null | undefined;
  readonly configuredMinClientVersion?: string | null | undefined;
  readonly allowVersionMismatch?: boolean | undefined;
  readonly devMode?: boolean | undefined;
  readonly mode?: VersionCheckMode | undefined;
  readonly serverCanSelfUpdate?: boolean | undefined;
}

export type VersionCompatibilityResult =
  | {
      readonly compatible: true;
      readonly serverVersion: string;
      readonly clientVersion: string | null;
      readonly minClientVersion: string;
      readonly bypassedByDevMode: boolean;
      readonly updateOnlyAllowed: boolean;
    }
  | {
      readonly compatible: false;
      readonly reason: VersionIncompatibleReason;
      readonly outdatedSide: VersionOutdatedSide;
      readonly action: VersionUpdateAction;
      readonly serverVersion: string;
      readonly clientVersion: string | null;
      readonly minClientVersion: string;
      readonly guidance: string;
    };

function formatVersionIncompatibleGuidance(input: {
  readonly reason: VersionIncompatibleReason;
  readonly outdatedSide: VersionOutdatedSide;
  readonly action: VersionUpdateAction;
  readonly serverVersion: string;
  readonly clientVersion: string | null;
  readonly minClientVersion: string;
}): string {
  switch (input.reason) {
    case "client_version_required":
      return `This environment requires Onicode ${input.minClientVersion} or newer. Update Onicode to connect.`;
    case "client_below_min_version":
      if (input.outdatedSide === "both") {
        return `Onicode ${input.minClientVersion} or newer is required. Update both this app (${input.clientVersion ?? "unknown"}) and the environment (${input.serverVersion}).`;
      }
      return `Onicode ${input.clientVersion ?? "unknown"} is below the minimum supported version (${input.minClientVersion}). Update Onicode to continue.`;
    case "client_outdated":
      return `This app (${input.clientVersion ?? "unknown"}) is older than the environment (${input.serverVersion}). Update Onicode to ${input.serverVersion} to connect.`;
    case "server_outdated":
      return input.action === "update_server"
        ? `This environment (${input.serverVersion}) is older than this app (${input.clientVersion ?? "unknown"}). Update the environment to ${input.clientVersion ?? "unknown"} to connect.`
        : `This environment (${input.serverVersion}) is older than this app (${input.clientVersion ?? "unknown"}). Run \`onicode update\` on the environment host to update to ${input.clientVersion ?? "unknown"}.`;
  }
}

export function evaluateVersionCompatibility(
  input: EvaluateVersionCompatibilityInput,
): VersionCompatibilityResult {
  const mode = input.mode ?? "normal";
  const serverVersion = normalizeStrictSemver(input.serverVersion) ?? input.serverVersion.trim();
  const clientVersion = normalizeStrictSemver(input.clientVersion);
  const configuredMin = normalizeStrictSemver(input.configuredMinClientVersion);
  const minClientVersion = resolveEffectiveMinClientVersion(serverVersion, [configuredMin]);
  const serverIsDev = isDevVersion(serverVersion);
  const devContext = input.devMode === true || serverIsDev;

  if (input.allowVersionMismatch === true && devContext) {
    return {
      compatible: true,
      serverVersion,
      clientVersion,
      minClientVersion,
      bypassedByDevMode: true,
      updateOnlyAllowed: false,
    };
  }

  if (clientVersion === null) {
    const reason: VersionIncompatibleReason = "client_version_required";
    const outdatedSide: VersionOutdatedSide = "client";
    const action: VersionUpdateAction = "update_client";
    return {
      compatible: false,
      reason,
      outdatedSide,
      action,
      serverVersion,
      clientVersion: null,
      minClientVersion,
      guidance: formatVersionIncompatibleGuidance({
        reason,
        outdatedSide,
        action,
        serverVersion,
        clientVersion: null,
        minClientVersion,
      }),
    };
  }

  // Enforce explicit minimum client version (Force Update / ManagedPolicy / CLI flag) strictly,
  // even in dev mode, so Force Update policies can be verified locally unless allowVersionMismatch is set.
  if (configuredMin !== null && compareSemverVersions(clientVersion, configuredMin) < 0) {
    const reason: VersionIncompatibleReason = "client_below_min_version";
    const outdatedSide: VersionOutdatedSide =
      compareSemverVersions(serverVersion, configuredMin) < 0 ? "both" : "client";
    const action: VersionUpdateAction = "update_client";
    return {
      compatible: false,
      reason,
      outdatedSide,
      action,
      serverVersion,
      clientVersion,
      minClientVersion,
      guidance: formatVersionIncompatibleGuidance({
        reason,
        outdatedSide,
        action,
        serverVersion,
        clientVersion,
        minClientVersion,
      }),
    };
  }

  const clientIsDev = isDevVersion(clientVersion);
  if ((input.devMode === true && (serverIsDev || clientIsDev)) || (serverIsDev && clientIsDev)) {
    return {
      compatible: true,
      serverVersion,
      clientVersion,
      minClientVersion,
      bypassedByDevMode: true,
      updateOnlyAllowed: false,
    };
  }

  const compared = compareSemverVersions(clientVersion, serverVersion);
  if (compared === 0) {
    return {
      compatible: true,
      serverVersion,
      clientVersion,
      minClientVersion,
      bypassedByDevMode: false,
      updateOnlyAllowed: false,
    };
  }

  if (compared < 0) {
    const reason: VersionIncompatibleReason = "client_outdated";
    const outdatedSide: VersionOutdatedSide = "client";
    const action: VersionUpdateAction = "update_client";
    return {
      compatible: false,
      reason,
      outdatedSide,
      action,
      serverVersion,
      clientVersion,
      minClientVersion,
      guidance: formatVersionIncompatibleGuidance({
        reason,
        outdatedSide,
        action,
        serverVersion,
        clientVersion,
        minClientVersion,
      }),
    };
  }

  // Client is newer than the server: permit only the update-only recovery channel so the client
  // can trigger a server self-update / desktop update to bring both sides back in sync.
  if (mode === "update-only") {
    return {
      compatible: true,
      serverVersion,
      clientVersion,
      minClientVersion,
      bypassedByDevMode: false,
      updateOnlyAllowed: true,
    };
  }

  const reason: VersionIncompatibleReason = "server_outdated";
  const outdatedSide: VersionOutdatedSide = "server";
  const action: VersionUpdateAction =
    input.serverCanSelfUpdate === true ? "update_server" : "update_server_manually";
  return {
    compatible: false,
    reason,
    outdatedSide,
    action,
    serverVersion,
    clientVersion,
    minClientVersion,
    guidance: formatVersionIncompatibleGuidance({
      reason,
      outdatedSide,
      action,
      serverVersion,
      clientVersion,
      minClientVersion,
    }),
  };
}

export interface EvaluatePeerVersionCompatibilityInput {
  readonly localVersion: string;
  readonly localConfiguredMinClientVersion?: string | null | undefined;
  readonly peerVersion: string | null | undefined;
  readonly peerMinClientVersion?: string | null | undefined;
  readonly allowVersionMismatch?: boolean | undefined;
  readonly devMode?: boolean | undefined;
}

export type PeerVersionCompatibilityResult =
  | {
      readonly compatible: true;
      readonly localVersion: string;
      readonly peerVersion: string | null;
      readonly minVersion: string;
      readonly bypassedByDevMode: boolean;
    }
  | {
      readonly compatible: false;
      readonly reason: PeerVersionIncompatibleReason;
      readonly outdatedSide: PeerVersionOutdatedSide;
      readonly localVersion: string;
      readonly peerVersion: string | null;
      readonly minVersion: string;
      readonly message: string;
    };

export function evaluatePeerVersionCompatibility(
  input: EvaluatePeerVersionCompatibilityInput,
): PeerVersionCompatibilityResult {
  const localVersion = normalizeStrictSemver(input.localVersion) ?? input.localVersion.trim();
  const peerVersion = normalizeStrictSemver(input.peerVersion);
  const localConfiguredMin = normalizeStrictSemver(input.localConfiguredMinClientVersion);
  const peerMin = normalizeStrictSemver(input.peerMinClientVersion);
  const minVersion = maxSemverVersion([localVersion, localConfiguredMin, peerMin], localVersion);
  const localIsDev = isDevVersion(localVersion);
  const devContext = input.devMode === true || localIsDev;

  if (input.allowVersionMismatch === true && devContext) {
    return {
      compatible: true,
      localVersion,
      peerVersion,
      minVersion,
      bypassedByDevMode: true,
    };
  }

  if (peerVersion === null) {
    return {
      compatible: false,
      reason: "peer_version_required",
      outdatedSide: "peer",
      localVersion,
      peerVersion: null,
      minVersion,
      message: `Linked environment did not report a valid Onicode version. Update it to ${minVersion}.`,
    };
  }

  if (localConfiguredMin !== null && compareSemverVersions(peerVersion, localConfiguredMin) < 0) {
    const outdatedSide: PeerVersionOutdatedSide =
      compareSemverVersions(localVersion, localConfiguredMin) < 0 ? "both" : "peer";
    return {
      compatible: false,
      reason: "peer_below_min_version",
      outdatedSide,
      localVersion,
      peerVersion,
      minVersion,
      message:
        outdatedSide === "both"
          ? `Both environments are below the minimum required version (${minVersion}). Update this environment (${localVersion}) and the linked environment (${peerVersion}).`
          : `Linked environment (${peerVersion}) is below the minimum required version (${minVersion}). Update it before linking.`,
    };
  }

  if (peerMin !== null && compareSemverVersions(localVersion, peerMin) < 0) {
    const outdatedSide: PeerVersionOutdatedSide =
      compareSemverVersions(peerVersion, peerMin) < 0 ? "both" : "local";
    return {
      compatible: false,
      reason: "local_below_min_version",
      outdatedSide,
      localVersion,
      peerVersion,
      minVersion,
      message:
        outdatedSide === "both"
          ? `Both environments are below the minimum required version (${minVersion}). Update this environment (${localVersion}) and the linked environment (${peerVersion}).`
          : `This environment (${localVersion}) is below the linked environment's minimum required version (${peerMin}). Update this environment to connect.`,
    };
  }

  const peerIsDev = isDevVersion(peerVersion);
  if ((input.devMode === true && (localIsDev || peerIsDev)) || (localIsDev && peerIsDev)) {
    return {
      compatible: true,
      localVersion,
      peerVersion,
      minVersion,
      bypassedByDevMode: true,
    };
  }

  const compared = compareSemverVersions(peerVersion, localVersion);
  if (compared === 0) {
    return {
      compatible: true,
      localVersion,
      peerVersion,
      minVersion,
      bypassedByDevMode: false,
    };
  }

  if (compared < 0) {
    return {
      compatible: false,
      reason: "peer_outdated",
      outdatedSide: "peer",
      localVersion,
      peerVersion,
      minVersion,
      message: `Linked environment (${peerVersion}) is older than this environment (${localVersion}). Update the linked environment to ${localVersion}.`,
    };
  }

  return {
    compatible: false,
    reason: "local_outdated",
    outdatedSide: "local",
    localVersion,
    peerVersion,
    minVersion,
    message: `This environment (${localVersion}) is older than the linked environment (${peerVersion}). Update this environment to ${peerVersion}.`,
  };
}
