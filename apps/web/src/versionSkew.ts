import type {
  ServerConfig,
  ServerInstallation,
  ServerSelfUpdateCapability,
  VersionMismatchDetails,
} from "@onicode/contracts";
import type { ServerUpdateState } from "@onicode/client-runtime/state/server";
import { compareSemverVersions, parseSemver } from "@onicode/shared/semver";
import { mSource, msg } from "gt-react";

import { APP_VERSION } from "./branding";
import type { MessageResolver } from "./i18n/messages";

export interface VersionMismatch {
  readonly clientVersion: string;
  readonly serverVersion: string;
  readonly hint: string;
}

const dismissedServerUpdateFailures = new WeakSet<ServerUpdateState>();

export function isServerUpdateFailureDismissed(state: ServerUpdateState): boolean {
  return state.status === "failed" && dismissedServerUpdateFailures.has(state);
}

export function dismissServerUpdateFailure(state: ServerUpdateState): void {
  if (state.status === "failed") dismissedServerUpdateFailures.add(state);
}

function normalizeVersion(version: string | null | undefined): string | null {
  const trimmed = version?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : null;
}

function versionCore(version: string): string {
  return version.replace(/[-+].*$/, "");
}

export function resolveVersionMismatch(
  serverVersion: string | null | undefined,
  clientVersion: string = APP_VERSION,
  resolve: MessageResolver = mSource,
): VersionMismatch | null {
  const normalizedClientVersion = normalizeVersion(clientVersion);
  const normalizedServerVersion = normalizeVersion(serverVersion);
  if (!normalizedClientVersion || !normalizedServerVersion) {
    return null;
  }

  const clientCore = versionCore(normalizedClientVersion);
  const serverCore = versionCore(normalizedServerVersion);
  const serverIsBehind =
    parseSemver(clientCore) && parseSemver(serverCore)
      ? compareSemverVersions(serverCore, clientCore) < 0
      : normalizedServerVersion !== normalizedClientVersion;
  if (!serverIsBehind) {
    return null;
  }

  return {
    clientVersion: normalizedClientVersion,
    serverVersion: normalizedServerVersion,
    hint: resolve(msg("Version mismatch. Sync the client and server to the same Onicode version.")),
  };
}

export function resolveServerConfigVersionMismatch(
  serverConfig: Pick<ServerConfig, "environment"> | null | undefined,
  resolve: MessageResolver = mSource,
): VersionMismatch | null {
  return resolveVersionMismatch(serverConfig?.environment.serverVersion, APP_VERSION, resolve);
}

export function resolveServerSelfUpdateCapability(
  serverConfig: Pick<ServerConfig, "environment"> | null | undefined,
): ServerSelfUpdateCapability | null {
  return serverConfig?.environment.capabilities.serverSelfUpdate ?? null;
}

export function supportsDesktopAppUpdate(
  serverConfig: Pick<ServerConfig, "environment"> | null | undefined,
): boolean {
  return serverConfig?.environment.capabilities.desktopAppUpdate === true;
}

export function manualServerUpdateCommand(
  targetVersion: string,
  installation?: ServerInstallation,
): string {
  const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
  if (installation?.kind === "npm-global") {
    return `npm install --global --prefix ${quote(installation.prefix)} onicode@${targetVersion}`;
  }
  if (installation?.kind === "oni-launcher") {
    // An inherited ONICODE_HOME would otherwise send the update to a home the launcher is not in.
    return `${quote(installation.launcher)} update --base-dir ${quote(installation.baseDir)} ${targetVersion}`;
  }
  const runner =
    installation?.kind === "pnpm-dlx" ? "pnpm dlx" : installation?.kind === "bunx" ? "bunx" : "npx";
  return `${runner} onicode@${targetVersion}`;
}

export function versionMismatchHeadline(
  mismatch: VersionMismatchDetails | undefined,
  resolve: MessageResolver = mSource,
): string {
  if (mismatch?.outdatedSide === "server") {
    return resolve(msg("Server update required"));
  }
  if (mismatch?.outdatedSide === "client") {
    return resolve(msg("App update required"));
  }
  return resolve(msg("Version mismatch"));
}

export function formatVersionMismatchPair(
  mismatch: VersionMismatchDetails,
  resolve: MessageResolver = mSource,
): string {
  if (mismatch.reason === "client_below_min_version" && mismatch.minClientVersion !== null) {
    return resolve(
      msg`App ${{ clientVersion: mismatch.clientVersion ?? "unknown" }} · Min ${{ minClientVersion: mismatch.minClientVersion }}`,
    );
  }
  return resolve(
    msg`App ${{ clientVersion: mismatch.clientVersion ?? "unknown" }} · Server ${{ serverVersion: mismatch.serverVersion }}`,
  );
}
