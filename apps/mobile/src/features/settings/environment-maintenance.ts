import {
  AuthEnvironmentMaintainScope,
  sessionGrantsScope,
  type AuthSessionState,
  type ExecutionEnvironmentCapabilities,
  type ServerProvider,
} from "@onicode/contracts";
import { translatableError } from "@onicode/client-runtime/errors";
import { getProviderReinstallCommand } from "@onicode/client-runtime/providerReinstall";
import { CLI_RELEASES_PAGE_URL, newestCliReleaseVersion } from "@onicode/shared/cliRelease";
import { compareSemverVersions } from "@onicode/shared/semver";
import { msg } from "gt-react-native";
import * as Schema from "effect/Schema";

export function canMaintainEnvironment(session: AuthSessionState | null, connected: boolean) {
  return (
    connected &&
    session?.authenticated === true &&
    sessionGrantsScope(session, AuthEnvironmentMaintainScope)
  );
}

export function supportsEnvironmentUpdate(
  capabilities: Pick<ExecutionEnvironmentCapabilities, "serverSelfUpdate" | "desktopAppUpdate">,
) {
  return (
    capabilities.serverSelfUpdate !== undefined &&
    (capabilities.serverSelfUpdate !== "desktop-managed" || capabilities.desktopAppUpdate === true)
  );
}

/** What a provider row offers: its version update, or a reinstall when the install cannot start. */
export function environmentProviderAction(provider: ServerProvider): "update" | "reinstall" | null {
  if (provider.updateState?.status === "running" || provider.updateState?.status === "queued")
    return null;
  const compatibility = provider.compatibilityAdvisory?.latestVersionStatus;
  if (
    provider.installed &&
    provider.availability !== "unavailable" &&
    provider.versionAdvisory?.status === "behind_latest" &&
    provider.versionAdvisory.canUpdate &&
    provider.versionAdvisory.latestVersion !== null &&
    compatibility !== "broken" &&
    compatibility !== "unsupported"
  )
    return "update";
  return getProviderReinstallCommand(provider) === null ? null : "reinstall";
}

const decodeRelease = Schema.decodeUnknownSync(
  Schema.Struct({ tag_name: Schema.String, draft: Schema.optionalKey(Schema.Boolean) }),
);

export async function findEnvironmentUpdate(currentVersion: string, signal: AbortSignal) {
  // The public release page avoids the anonymous API quota shared by devices on the same network.
  const response = await fetch(`${CLI_RELEASES_PAGE_URL}/latest`, {
    signal,
    headers: { Accept: "application/json" },
  });
  if (!response.ok) {
    throw translatableError(
      msg("Could not check releases ({status}). Try again.", { status: response.status }),
    );
  }
  const version = newestCliReleaseVersion([decodeRelease(await response.json())]);
  if (version === undefined) throw translatableError(msg("No release was found."));
  return compareSemverVersions(version, currentVersion) > 0 ? version : null;
}
