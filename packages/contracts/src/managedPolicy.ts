import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

import { CliArgsString, isNonBlank, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { SemverVersionString } from "./versionSync.ts";
import { ProviderDriverKind, ProviderInstanceEnvironmentVariableName } from "./providerInstance.ts";
import { isRuntimeModeAbove, RuntimeMode } from "./providerPolicy.ts";

/**
 * One server setting an administrator manages, keyed in the policy by its dot path in the
 * encoded `ServerSettings` (for example `storageCleanup.logsAfterDays`). `locked: false`
 * replaces the built-in default; `locked: true` also stops users and agents from changing it.
 */
export const ManagedPolicySetting = Schema.Struct({
  value: Schema.Unknown,
  locked: Schema.Boolean,
});
export type ManagedPolicySetting = typeof ManagedPolicySetting.Type;

/**
 * Fields an administrator pins on every instance of one driver, merged over the user's instance
 * when settings are read. `binaryPath` and `launchArgs` land in the driver's `config`, so a driver
 * without that config field rejects the policy. `locked: false` fills only what the user left empty.
 */
export const ManagedProviderInstance = Schema.Struct({
  locked: Schema.Boolean,
  environment: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({ name: ProviderInstanceEnvironmentVariableName, value: Schema.String }),
    ),
  ),
  binaryPath: Schema.optionalKey(TrimmedNonEmptyString),
  launchArgs: Schema.optionalKey(CliArgsString.check(isNonBlank)),
});
export type ManagedProviderInstance = typeof ManagedProviderInstance.Type;

export const ManagedProviderLimits = Schema.Struct({
  /** Only these drivers run; instances of any other driver show as unavailable. */
  allowedDrivers: Schema.optionalKey(Schema.NonEmptyArray(ProviderDriverKind)),
  instances: Schema.optionalKey(Schema.Record(ProviderDriverKind, ManagedProviderInstance)),
});
export type ManagedProviderLimits = typeof ManagedProviderLimits.Type;

/**
 * How Onicode updates itself. `auto` is the default: it checks and downloads, and installs only
 * when a user asks. `off` never checks, for machines that get Onicode through MDM.
 */
export const ManagedUpdatesMode = Schema.Literals(["auto", "off"]);
export type ManagedUpdatesMode = typeof ManagedUpdatesMode.Type;

const HttpsUrl = TrimmedNonEmptyString.check(
  Schema.makeFilter((value: string) => /^https:\/\/[^\s/]+/i.test(value.trim()), {
    expected: "an https URL",
  }),
);

export const ManagedUpdatesPolicy = Schema.Struct({
  mode: ManagedUpdatesMode,
  /** A generic electron-updater feed the desktop app updates from instead of Onicode's own. */
  feedUrl: Schema.optionalKey(HttpsUrl),
  /** Minimum Onicode client version allowed to connect to this server. */
  minClientVersion: Schema.optionalKey(SemverVersionString),
});
export type ManagedUpdatesPolicy = typeof ManagedUpdatesPolicy.Type;

/** A kind of client the server may accept, mapped onto `ServerAuthPolicy`. */
export const ManagedPolicyClient = Schema.Literals(["desktop", "local", "remote"]);
export type ManagedPolicyClient = typeof ManagedPolicyClient.Type;

export const ManagedSyncPolicy = Schema.Struct({
  /** `false` disables cross-environment profile sync completely on this host. */
  enabled: Schema.optionalKey(Schema.Boolean),
  /** `false` forbids BYO Folder/S3 offline relay backends. */
  allowRelay: Schema.optionalKey(Schema.Boolean),
  /** `false` disables per-origin auto-accept for updating synced skills. */
  allowSkillAutoAccept: Schema.optionalKey(Schema.Boolean),
  /**
   * `true` opts a managed environment into directional receiver-local execution trust
   * (`member_exec_trust`). Default-deny on any managed profile when omitted or `false`.
   */
  allowMemberExecTrust: Schema.optionalKey(Schema.Boolean),
  /** `false` disables end-to-end encrypted credential sync across machines. */
  allowCredentials: Schema.optionalKey(Schema.Boolean),
  /** Caps synced local/native plugin tree bundles in bytes. */
  maxPluginBundleBytes: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 * 1024 * 1024 })),
  ),
});
export type ManagedSyncPolicy = typeof ManagedSyncPolicy.Type;

/**
 * Restrictions that are not settings: users cannot opt out of them anywhere. For the boolean
 * capabilities, omitted means allowed and only `false` restricts.
 */
export const ManagedPolicyLimits = Schema.Struct({
  /** The broadest runtime mode any thread may be created in, switched to, or run turns in. */
  maxRuntimeMode: Schema.optionalKey(RuntimeMode),
  /** Clients the server accepts. Without `remote`, nothing off this machine can pair. */
  clients: Schema.optionalKey(Schema.NonEmptyArray(ManagedPolicyClient)),
  webhookTasks: Schema.optionalKey(Schema.Boolean),
  browserCookieImport: Schema.optionalKey(Schema.Boolean),
  /** `false` turns the preview tunnel off: no client reaches this machine's loopback ports. */
  previewTunnel: Schema.optionalKey(Schema.Boolean),
  /** `false` turns a project's `worktreeLayout` commands off: none runs, approved or not. */
  worktreeLayoutCommands: Schema.optionalKey(Schema.Boolean),
  sync: Schema.optionalKey(ManagedSyncPolicy),
  /** `false` turns links to other environments off, existing ones included; they can still be unlinked. */
  linkedEnvironments: Schema.optionalKey(Schema.Boolean),
  providers: Schema.optionalKey(ManagedProviderLimits),
  updates: Schema.optionalKey(ManagedUpdatesPolicy),
});
export type ManagedPolicyLimits = typeof ManagedPolicyLimits.Type;

/** The limits clients see: what the server enforces, which can be broader than the file says. */
export const ManagedPolicySummaryLimits = Schema.Struct({
  maxRuntimeMode: Schema.optionalKey(RuntimeMode),
  clients: Schema.optionalKey(Schema.NonEmptyArray(ManagedPolicyClient)),
  webhookTasks: Schema.optionalKey(Schema.Boolean),
  browserCookieImport: Schema.optionalKey(Schema.Boolean),
  previewTunnel: Schema.optionalKey(Schema.Boolean),
  worktreeLayoutCommands: Schema.optionalKey(Schema.Boolean),
  sync: Schema.optionalKey(ManagedSyncPolicy),
  linkedEnvironments: Schema.optionalKey(Schema.Boolean),
  providers: Schema.optionalKey(
    Schema.Struct({
      /** Absent means every driver is allowed. */
      allowedDrivers: Schema.optionalKey(Schema.NonEmptyArray(ProviderDriverKind)),
      /**
       * Per driver, the instance fields users cannot change, as dot paths into the instance
       * envelope: `config.binaryPath`, `config.launchArgs`, `environment.<NAME>`. A bare
       * `environment` means every variable, as under `maxRuntimeMode`, where each driver's
       * launch configuration belongs to the administrator.
       */
      lockedInstanceFields: Schema.optionalKey(
        Schema.Record(ProviderDriverKind, Schema.Array(Schema.String)),
      ),
    }),
  ),
  /** No `feedUrl`: it can carry a token, and only the desktop app, which reads the file, uses it. */
  updates: Schema.optionalKey(ManagedUpdatesPolicy.mapFields(Struct.omit(["feedUrl"]))),
});
export type ManagedPolicySummaryLimits = typeof ManagedPolicySummaryLimits.Type;

/**
 * The machine-wide policy file an administrator deploys. Decoded with excess properties
 * rejected: a key this build does not know might be a restriction it cannot enforce, and
 * starting anyway would look managed without being managed.
 */
export const ManagedPolicyDocument = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  /** Shown to users as "Managed by <organization>". */
  organization: TrimmedNonEmptyString,
  supportUrl: Schema.optionalKey(TrimmedNonEmptyString),
  settings: Schema.optionalKey(Schema.Record(Schema.String, ManagedPolicySetting)),
  limits: Schema.optionalKey(ManagedPolicyLimits),
});
export type ManagedPolicyDocument = typeof ManagedPolicyDocument.Type;

/** What clients learn about the policy: enough to explain a locked control, no values. */
export const ManagedPolicySummary = Schema.Struct({
  organization: TrimmedNonEmptyString,
  supportUrl: Schema.optionalKey(TrimmedNonEmptyString),
  /** Dot paths into `ServerSettings` that users cannot change. */
  lockedSettings: Schema.Array(Schema.String),
  /** What the server enforces; a missing key means no limit. */
  limits: Schema.optionalKey(ManagedPolicySummaryLimits),
});
export type ManagedPolicySummary = typeof ManagedPolicySummary.Type;

/** The message every surface shows when the policy stops an update. */
export function managedUpdatesMessage(organization: string): string {
  return `${organization} manages Onicode updates.`;
}

/** Whether `path` is locked itself, sits inside a locked setting, or contains one. */
export function isManagedSettingPath(
  summary: Pick<ManagedPolicySummary, "lockedSettings"> | undefined,
  path: string,
): boolean {
  if (summary === undefined) return false;
  return summary.lockedSettings.some(
    (locked) => locked === path || locked.startsWith(`${path}.`) || path.startsWith(`${locked}.`),
  );
}

/** The one shape users see when policy refuses something: "Example Corp's policy does not allow webhook tasks." */
export function managedPolicyDeniedMessage(organization: string, capability: string): string {
  return `${organization}'s policy does not allow ${capability}.`;
}

const RUNTIME_MODE_LABELS: Record<RuntimeMode, string> = {
  "approval-required": "Supervised",
  "auto-accept-edits": "Auto-accept edits",
  auto: "Auto",
  "full-access": "Full access",
};

/** "Example Corp limits threads to Auto-accept edits." */
export function managedRuntimeModeCeilingMessage(organization: string, ceiling: RuntimeMode) {
  return `${organization} limits threads to ${RUNTIME_MODE_LABELS[ceiling]}.`;
}

/** Why `mode` is unavailable on an environment with `summary`, or undefined when it is allowed. */
export function managedRuntimeModeDenial(
  summary: ManagedPolicySummary | undefined,
  mode: RuntimeMode,
): string | undefined {
  const ceiling = summary?.limits?.maxRuntimeMode;
  return summary !== undefined && ceiling !== undefined && isRuntimeModeAbove(mode, ceiling)
    ? managedRuntimeModeCeilingMessage(summary.organization, ceiling)
    : undefined;
}

/**
 * `mode` when the policy allows it, else the broadest of `modes` (narrowest first) that it does:
 * where a thread or task above the ceiling switches down to. Undefined when none is allowed.
 */
export function clampManagedRuntimeMode(
  summary: ManagedPolicySummary | undefined,
  mode: RuntimeMode,
  modes: ReadonlyArray<RuntimeMode> = RuntimeMode.literals,
): RuntimeMode | undefined {
  const ceiling = summary?.limits?.maxRuntimeMode;
  if (!isRuntimeModeAbove(mode, ceiling)) return mode;
  return modes.findLast((candidate) => !isRuntimeModeAbove(candidate, ceiling));
}

/**
 * Picks the broadest supported mode at or below `mode` (never escalating above it), falling back
 * to `"approval-required"` when `supported` only advertises modes broader than `mode`.
 */
export function stepDownRuntimeMode(
  mode: RuntimeMode,
  supported: ReadonlyArray<RuntimeMode> | undefined,
): RuntimeMode {
  if (supported === undefined || supported.length === 0 || supported.includes(mode)) {
    return mode;
  }
  return (
    RuntimeMode.literals.findLast(
      (candidate) => !isRuntimeModeAbove(candidate, mode) && supported.includes(candidate),
    ) ?? "approval-required"
  );
}

const CAPABILITY_LABELS = {
  remoteClients: "connecting from other devices",
  webhookTasks: "webhook tasks",
  browserCookieImport: "importing browser cookies",
  previewTunnel: "opening this machine's local servers on other devices",
  worktreeLayoutCommands: "project worktree layout commands",
  profileSync: "cross-environment profile sync",
  profileSyncRelay: "offline profile sync relays",
  profileSyncSkillAutoAccept: "automatic updates for synced skills",
  profileSyncMemberExecTrust: "automatic execution approval from trusted synced machines",
  profileSyncCredentials: "encrypted credential sync",
  linkedEnvironments: "linked environments",
} as const;

/** Why a capability is unavailable on an environment with `summary`, or undefined when allowed. */
export function managedCapabilityDenial(
  summary: ManagedPolicySummary | undefined,
  capability: keyof typeof CAPABILITY_LABELS,
): string | undefined {
  if (summary === undefined) return undefined;
  const limits = summary.limits;
  const remoteDisabled = limits?.clients !== undefined && !limits.clients.includes("remote");
  // Directional member execution trust is strictly default-deny on any managed profile unless
  // an administrator explicitly grants `limits.sync.allowMemberExecTrust: true`.
  if (capability === "profileSyncMemberExecTrust") {
    const allowed =
      !remoteDisabled &&
      limits?.sync?.enabled !== false &&
      limits?.sync?.allowMemberExecTrust === true;
    return allowed
      ? undefined
      : managedPolicyDeniedMessage(summary.organization, CAPABILITY_LABELS[capability]);
  }
  if (limits === undefined) return undefined;
  const denied =
    capability === "remoteClients"
      ? remoteDisabled
      : capability === "profileSync"
        ? remoteDisabled || limits.sync?.enabled === false
        : capability === "profileSyncRelay"
          ? remoteDisabled || limits.sync?.enabled === false || limits.sync?.allowRelay === false
          : capability === "profileSyncSkillAutoAccept"
            ? remoteDisabled ||
              limits.sync?.enabled === false ||
              limits.sync?.allowSkillAutoAccept === false
            : capability === "profileSyncCredentials"
              ? remoteDisabled ||
                limits.sync?.enabled === false ||
                limits.sync?.allowCredentials === false
              : limits[capability] === false;
  return denied
    ? managedPolicyDeniedMessage(summary.organization, CAPABILITY_LABELS[capability])
    : undefined;
}

export function managedSyncMaxPluginBundleBytes(
  summary: ManagedPolicySummary | undefined,
  defaultCap: number,
): number {
  const configured = summary?.limits?.sync?.maxPluginBundleBytes;
  return configured === undefined ? defaultCap : Math.min(defaultCap, configured);
}

/** Whether the preview tunnel serves: the setting is on and no policy switches it off. */
export function allowsPreviewTunnel(config: {
  readonly settings: { readonly enablePreviewTunnel: boolean };
  readonly managedPolicy?: ManagedPolicySummary | undefined;
}): boolean {
  return (
    config.settings.enablePreviewTunnel && config.managedPolicy?.limits?.previewTunnel !== false
  );
}

/** Whether the policy lets `driver` run; clients name it with their own provider label. */
export function isManagedDriverAllowed(
  summary: ManagedPolicySummary | undefined,
  driver: ProviderDriverKind,
): boolean {
  const allowed = summary?.limits?.providers?.allowedDrivers;
  return allowed === undefined || allowed.includes(driver);
}

/** Why updates are unavailable on an environment with `summary`, or undefined when allowed. */
export function managedUpdatesDenial(summary: ManagedPolicySummary | undefined) {
  return summary?.limits?.updates?.mode === "off"
    ? managedUpdatesMessage(summary.organization)
    : undefined;
}
