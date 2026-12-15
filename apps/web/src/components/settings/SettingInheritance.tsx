import { useAtomValue } from "@effect/atom-react";
import { idleCompactionModeLabel } from "@onicode/client-runtime/contract-labels";
import { environmentIdsKey } from "@onicode/client-runtime/state/environment-atom-list";
import {
  DEFAULT_SERVER_SETTINGS,
  type EnvironmentId,
  globalIdleCompaction,
  IdleCompactionMode,
  isManagedSettingPath,
  PROJECT_FILE_BACKED_SETTINGS,
  PROJECT_SCOPED_SYNC_RULES,
  type ProjectFileBackedSettingKey,
  type ProjectId,
  ProviderInstanceId,
  resolveEnvironmentMachineKind,
  SERVER_SETTINGS_SYNC,
  type ServerProvider,
  type ServerSettings,
  type WorktreeSubmodules,
} from "@onicode/contracts";
import { CheckIcon, ChevronRightIcon, LayersIcon, TriangleAlertIcon } from "~/icons";
import * as Equal from "effect/Equal";
import { AsyncResult } from "effect/reactivity";
import { msg, T, useGT, useMessages, plural, part, type Msg } from "gt-react";
import { useState } from "react";

import { m, type MessageResolver } from "../../i18n/messages";
import { cn } from "../../lib/utils";
import { useEnvironmentProviders, type EnvironmentPresentation } from "../../state/environments";
import {
  offersProfileSync,
  profileSyncEnvironment,
  profileSyncMachineOverridesListAtom,
  repoBindingsListAtom,
} from "../../state/profileSync";
import { useAtomCommand } from "../../state/use-atom-command";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { resolveEnvModeLabel, WORKTREE_SUBMODULES_LABELS } from "../BranchToolbar.logic";
import { PULL_REQUEST_MERGE_METHOD_LABELS } from "../pullRequest/pullRequestDetail.logic";
import { Button, InlineButton } from "../ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { useOptionalSettingsScope } from "./SettingsScopeContext";
import type { ProjectOverrideEntry, ScopedSettingsTarget, SettingField } from "./scopedSettings";
import {
  isProjectScopedSettingKey,
  overrideChangesField,
  pickSettingField,
  settingFieldPaths,
} from "./scopedSettings";
import { settingsScopeEnvironmentLabels } from "./settingsScopeAxis";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { toastManager } from "../ui/toast";

export interface InheritanceLayer {
  readonly key:
    | "managed"
    | "project"
    | "shared-repo"
    | "environment"
    | "shared-profile"
    | "onicode.json"
    | "built-in";
  readonly label: string;
  readonly value: string;
  readonly effective: boolean;
  readonly set: boolean;
}

export interface SettingInheritanceSyncContext {
  readonly profileActive?: boolean;
  readonly machineOverridden?: boolean;
  readonly sharedRepoActive?: boolean;
  readonly sharedRepoLabel?: string;
  readonly checkoutOverridden?: boolean;
  readonly managedLocked?: boolean;
  readonly managedOrganization?: string;
}

const MODEL_SELECTION_SETTING_KEYS: ReadonlySet<keyof ServerSettings> = new Set([
  "defaultModelSelection",
  "fallbackModelSelection",
  "textGenerationModelSelection",
  "sourceControlWriterModelSelection",
  "reviewGuideModelSelection",
  "speechPostProcessingModelSelection",
]);

function isModelSelectionValue(
  value: unknown,
): value is { readonly instanceId?: string; readonly provider?: string; readonly model: string } {
  return (
    typeof value === "object" &&
    value !== null &&
    "model" in value &&
    typeof value.model === "string" &&
    value.model.length > 0
  );
}

/**
 * Explains when a synced/shared model selection cannot run on a machine because its provider
 * instance is absent, disabled, or unavailable there, instead of silently falling back.
 */
export function resolveUnavailableModelNotice(input: {
  readonly key: keyof ServerSettings;
  readonly value: unknown;
  readonly settings: ServerSettings;
  readonly providers: ReadonlyArray<ServerProvider> | undefined;
  readonly tierLabel: string;
  readonly resolve?: MessageResolver;
}): string | null {
  if (!MODEL_SELECTION_SETTING_KEYS.has(input.key) || !isModelSelectionValue(input.value)) {
    return null;
  }
  const resolve = input.resolve ?? m;
  const instanceId = input.value.instanceId ?? input.value.provider;
  if (!instanceId) return null;
  const instanceKey = ProviderInstanceId.make(instanceId);
  const instanceConfig = input.settings.providerInstances[instanceKey];
  const runtimeProvider = input.providers?.find(
    (candidate) =>
      candidate.instanceId === instanceKey || candidate.driver === instanceConfig?.driver,
  );
  const providerName =
    instanceConfig?.displayName ??
    runtimeProvider?.displayName ??
    runtimeProvider?.instanceId ??
    instanceId;
  const enabled = instanceConfig?.enabled ?? runtimeProvider?.enabled ?? false;
  const available =
    runtimeProvider === undefined
      ? instanceConfig !== undefined
      : runtimeProvider.availability !== "unavailable" &&
        runtimeProvider.status !== "disabled" &&
        runtimeProvider.status !== "error";
  if (enabled && available) return null;
  return resolve(
    msg`${{ tier: input.tierLabel }}: ${{ model: input.value.model }} (unavailable here: ${{ provider: providerName }} not set up)`,
  );
}

const WRITING_STYLE_LABELS: Record<string, string> = {
  repo_conventions: msg("Repository conventions"),
  conventional_commits: msg("Conventional Commits"),
  custom: msg("Custom instructions"),
};

const BACKGROUND_ACTIVITY_PROFILE_LABELS: Record<string, string | Msg> = {
  balanced: msg("Balanced"),
  performance: msg("Performance"),
  "battery-saver": msg("Battery saver"),
  custom: msg({ context: "background activity power profile" })`Advanced`,
};

function formatValue(
  key: keyof ServerSettings,
  value: unknown,
  resolve: MessageResolver = m,
): string {
  if (value === null || value === undefined) {
    return key === "pullRequestMergeMethod"
      ? resolve(msg("Last selected"))
      : key === "sidebarAutoSettleAfterDays"
        ? resolve(msg("Never"))
        : key === "defaultModelSelection"
          ? resolve(msg("Automatic"))
          : key === "sourceControlWriterModelSelection"
            ? resolve(msg("Text generation model"))
            : key === "reviewGuideModelSelection"
              ? resolve(msg("Source control writer model"))
              : key === "defaultThreadEnvMode" || key === "worktreeSubmodules"
                ? resolve(msg("Inherit"))
                : resolve(msg("Not set"));
  }
  if (typeof value === "boolean") {
    return value
      ? resolve(msg({ context: "setting value" })`On`)
      : resolve(msg({ context: "setting value" })`Off`);
  }
  if (typeof value === "number") {
    return key === "sidebarAutoSettleAfterDays"
      ? resolve(
          msg`${plural(
            { count: value },
            {
              one: part`${{ count: value }} day`,
              other: part`${{ count: value }} days`,
            },
          )}`,
        )
      : String(value);
  }
  if (typeof value === "string") {
    if (key === "defaultThreadEnvMode" && (value === "local" || value === "worktree")) {
      return resolveEnvModeLabel(value, resolve);
    }
    if (key === "worktreeSubmodules" && value in WORKTREE_SUBMODULES_LABELS) {
      return resolve(WORKTREE_SUBMODULES_LABELS[value as WorktreeSubmodules]);
    }
    if (key === "pullRequestMergeMethod" && value in PULL_REQUEST_MERGE_METHOD_LABELS) {
      return resolve(
        PULL_REQUEST_MERGE_METHOD_LABELS[value as keyof typeof PULL_REQUEST_MERGE_METHOD_LABELS],
      );
    }
    if (key === "idleCompaction" || key === "compactIdleThreads") {
      const mode = IdleCompactionMode.literals.find((candidate) => candidate === value);
      if (mode) return idleCompactionModeLabel(mode, resolve);
    }
    return value === "" ? resolve(msg("Empty")) : value;
  }
  if (Array.isArray(value)) {
    return resolve(
      msg`${plural(
        { count: value.length },
        {
          one: part`${{ count: value.length }} item`,
          other: part`${{ count: value.length }} items`,
        },
      )}`,
    );
  }
  if (typeof value === "object") {
    if (key === "backgroundActivity" && "profile" in value && typeof value.profile === "string") {
      const label = BACKGROUND_ACTIVITY_PROFILE_LABELS[value.profile];
      return label ? resolve(label) : value.profile;
    }
    if ("model" in value && typeof value.model === "string") return value.model;
    if ("mode" in value && typeof value.mode === "string") {
      if (key === "worktreeCleanup") {
        return value.mode === "off"
          ? resolve(msg({ context: "setting value" })`Off`)
          : resolve(msg({ context: "setting value" })`Custom`);
      }
      return key === "sourceControlWritingStyle"
        ? (() => {
            const label = WRITING_STYLE_LABELS[value.mode];
            return label ? resolve(label) : value.mode;
          })()
        : value.mode;
    }
  }
  return resolve(msg({ context: "setting value" })`Custom`);
}

function settingValueForLayer(settings: ServerSettings, key: keyof ServerSettings): unknown {
  return key === "idleCompaction" || key === "compactIdleThreads"
    ? globalIdleCompaction(settings)
    : settings[key];
}

export function isEnvironmentSettingCustomized(
  settings: ServerSettings,
  key: keyof ServerSettings,
  field?: SettingField,
): boolean {
  return !Equal.equals(
    pickSettingField(settingValueForLayer(settings, key), field),
    pickSettingField(settingValueForLayer(DEFAULT_SERVER_SETTINGS, key), field),
  );
}

const SETTINGS_EXEC_OVERRIDE_KEYS: ReadonlySet<keyof ServerSettings> = new Set([
  "defaultProjectScripts",
  "cloudSpeechCredentials",
]);

interface MachineOverrideTarget {
  readonly ns: "settings" | "settings-exec" | "repo-settings" | "repo-exec";
  readonly key: string;
  readonly scope: "machine" | "checkout";
}

/** Resolves the profile-sync override `(ns, key)` target for a setting row, or `null` when machine-local. */
export function resolveMachineOverrideTarget(
  key: keyof ServerSettings,
  projectId: ProjectId | null,
  boundRepoKey: string | null,
): MachineOverrideTarget | null {
  if (projectId === null) {
    if (SERVER_SETTINGS_SYNC[key] === "shared" || key === "storageCleanup") {
      return { ns: "settings", key: String(key), scope: "machine" };
    }
    if (SETTINGS_EXEC_OVERRIDE_KEYS.has(key)) {
      return { ns: "settings-exec", key: String(key), scope: "machine" };
    }
    return null;
  }
  if (boundRepoKey === null || !isProjectScopedSettingKey(key)) return null;
  const repoRule = PROJECT_SCOPED_SYNC_RULES[key];
  if (repoRule === "shared") {
    return { ns: "repo-settings", key: boundRepoKey, scope: "checkout" };
  }
  if (repoRule === "approval") {
    return { ns: "repo-exec", key: `${boundRepoKey}/${String(key)}`, scope: "checkout" };
  }
  return null;
}

/** Matches resolveProjectSettings + Profile Sync precedence order. */
export function settingInheritanceLayers(
  target: ScopedSettingsTarget,
  environmentSettings: ServerSettings,
  key: keyof ServerSettings,
  resolve: MessageResolver = m,
  syncContext?: SettingInheritanceSyncContext,
  field?: SettingField,
): readonly InheritanceLayer[] {
  const pick = (value: unknown): unknown => pickSettingField(value, field);
  const environmentValue = pick(settingValueForLayer(environmentSettings, key));
  const defaultValue = pick(settingValueForLayer(DEFAULT_SERVER_SETTINGS, key));
  const keySource = isProjectScopedSettingKey(key) ? target.sources[key] : "environment";
  const source =
    keySource === "project" &&
    !overrideChangesField(
      target.settings[key],
      settingValueForLayer(environmentSettings, key),
      field,
    )
      ? "environment"
      : keySource;
  const environmentSet = !Equal.equals(environmentValue, defaultValue);
  const fileBacked = isProjectFileBackedSettingKey(key);
  const managedLocked = syncContext?.managedLocked === true;
  const profileActive =
    syncContext?.profileActive === true &&
    (SERVER_SETTINGS_SYNC[key] === "shared" ||
      key === "storageCleanup" ||
      SETTINGS_EXEC_OVERRIDE_KEYS.has(key));
  const machineOverridden = syncContext?.machineOverridden === true;
  const sharedRepoActive =
    syncContext?.sharedRepoActive === true &&
    target.projectId !== null &&
    isProjectScopedSettingKey(key) &&
    (PROJECT_SCOPED_SYNC_RULES[key] === "shared" || PROJECT_SCOPED_SYNC_RULES[key] === "approval");

  const layers: InheritanceLayer[] = [];
  if (managedLocked) {
    layers.push({
      key: "managed",
      label: syncContext?.managedOrganization
        ? resolve(msg`Managed policy (${{ organization: syncContext.managedOrganization }})`)
        : resolve(msg("Managed policy")),
      value: formatValue(key, pick(target.settings[key]), resolve),
      effective: true,
      set: true,
    });
  }
  const checkoutOverridden = syncContext?.checkoutOverridden === true;
  const sharedRepoSet = sharedRepoActive && source === "project" && !checkoutOverridden;
  if (target.projectId !== null && isProjectScopedSettingKey(key)) {
    const checkoutSet = source === "project" && (!sharedRepoActive || checkoutOverridden);
    layers.push({
      key: "project",
      label: sharedRepoActive ? resolve(msg("This checkout")) : resolve(msg("Project")),
      value: checkoutSet
        ? formatValue(key, pick(target.settings[key]), resolve)
        : resolve(msg("Inherits")),
      effective: !managedLocked && checkoutSet,
      set: checkoutSet,
    });
  }
  if (sharedRepoActive) {
    layers.push({
      key: "shared-repo",
      label: syncContext?.sharedRepoLabel
        ? resolve(msg`Shared repo (${{ repo: syncContext.sharedRepoLabel }})`)
        : resolve(msg("Shared repo")),
      value: sharedRepoSet
        ? formatValue(key, pick(target.settings[key]), resolve)
        : checkoutOverridden && source === "project"
          ? resolve(msg("Overridden locally"))
          : resolve(msg("Inherits")),
      effective: !managedLocked && sharedRepoSet,
      set: sharedRepoSet,
    });
  }
  const machineSet = profileActive ? machineOverridden : environmentSet;
  layers.push({
    key: "environment",
    label: profileActive ? resolve(msg("This machine")) : target.label,
    value: machineSet ? formatValue(key, environmentValue, resolve) : resolve(msg("Inherits")),
    effective: !managedLocked && source === "environment" && machineSet,
    set: machineSet,
  });
  if (profileActive) {
    const sharedSet = environmentSet && !machineOverridden;
    layers.push({
      key: "shared-profile",
      label: resolve(msg("Shared profile")),
      value: sharedSet
        ? formatValue(key, environmentValue, resolve)
        : machineOverridden
          ? resolve(msg("Overridden locally"))
          : resolve(msg("Inherits")),
      effective: !managedLocked && source === "environment" && sharedSet,
      set: sharedSet,
    });
  }
  if (fileBacked && target.projectId !== null) {
    layers.push({
      key: "onicode.json",
      label: "onicode.json",
      value:
        source === "onicode.json"
          ? formatValue(key, pick(target.settings[key]), resolve)
          : resolve(msg("Inherits")),
      effective: !managedLocked && source === "onicode.json",
      set: source === "onicode.json",
    });
  }
  // File-backed defaults come from the resolver, not the schema's decoded null.
  const builtIn = fileBacked ? pick(PROJECT_FILE_BACKED_SETTINGS[key].builtIn) : defaultValue;
  const builtInEffective =
    !managedLocked && source === "environment" && !environmentSet && !machineOverridden;
  layers.push({
    key: "built-in",
    label: resolve(msg({ context: "built-in default value" })`Default`),
    value: formatValue(key, builtIn, resolve),
    effective: builtInEffective,
    set: true,
  });
  return layers;
}

function isProjectFileBackedSettingKey(
  key: keyof ServerSettings,
): key is ProjectFileBackedSettingKey {
  return Object.hasOwn(PROJECT_FILE_BACKED_SETTINGS, key);
}

export type SettingInheritanceState =
  | "default"
  | "environment"
  | "inherited"
  | "overridden"
  | "mixed";

export interface SettingOverridingProject extends ProjectOverrideEntry {
  readonly label: string;
  readonly open: () => void;
}

function MachineOverrideControls({
  environmentId,
  settingKey,
  overrideTarget,
  overridden,
  machineLabel,
  onSetMachineOverride,
  onResetToShared,
}: {
  readonly environmentId: EnvironmentId;
  readonly settingKey: keyof ServerSettings;
  readonly overrideTarget: MachineOverrideTarget;
  readonly overridden: boolean;
  readonly machineLabel?: string | undefined;
  readonly onSetMachineOverride?: (
    environmentId: EnvironmentId,
    key: keyof ServerSettings,
    target?: MachineOverrideTarget,
  ) => Promise<void> | void;
  readonly onResetToShared?: (
    environmentId: EnvironmentId,
    key: keyof ServerSettings,
    target?: MachineOverrideTarget,
  ) => Promise<void> | void;
}) {
  const gt = useGT();
  const canSetOverride = useAtomValue(
    profileSyncEnvironment.setMachineOverride.permissionAtom(environmentId),
  );
  const canResetShared = useAtomValue(
    profileSyncEnvironment.resetToShared.permissionAtom(environmentId),
  );
  const setMachineOverrideCommand = useAtomCommand(profileSyncEnvironment.setMachineOverride, {
    reportFailure: false,
  });
  const resetToSharedCommand = useAtomCommand(profileSyncEnvironment.resetToShared, {
    reportFailure: false,
  });
  const [busy, setBusy] = useState(false);

  const handleSetThisMachine = async () => {
    setBusy(true);
    if (onSetMachineOverride) {
      await onSetMachineOverride(environmentId, settingKey, overrideTarget);
      setBusy(false);
      return;
    }
    const result = await setMachineOverrideCommand({
      environmentId,
      input: { ns: overrideTarget.ns, key: overrideTarget.key, enabled: true },
    });
    setBusy(false);
    if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title:
          overrideTarget.scope === "checkout"
            ? gt`Could not override on this checkout`
            : gt`Could not override on this machine`,
      });
    }
  };

  const handleResetToShared = async () => {
    setBusy(true);
    if (onResetToShared) {
      await onResetToShared(environmentId, settingKey, overrideTarget);
      setBusy(false);
      return;
    }
    const result = await resetToSharedCommand({
      environmentId,
      input: { ns: overrideTarget.ns, key: overrideTarget.key },
    });
    setBusy(false);
    if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title:
          overrideTarget.scope === "checkout"
            ? gt`Could not reset to shared repo`
            : gt`Could not reset to shared profile`,
      });
    }
  };

  return (
    <div className="mt-2 flex flex-wrap items-center justify-between gap-1.5 border-t border-border px-2 pt-2">
      {machineLabel ? (
        <span className="min-w-0 truncate text-xs text-muted-foreground">{machineLabel}</span>
      ) : null}
      {overridden ? (
        <Button
          size="xs"
          variant="outline"
          disabled={busy || (!onResetToShared && !canResetShared)}
          onClick={() => void handleResetToShared()}
        >
          <T>Reset to shared</T>
        </Button>
      ) : (
        <Button
          size="xs"
          variant="outline"
          disabled={busy || (!onSetMachineOverride && !canSetOverride)}
          onClick={() => void handleSetThisMachine()}
        >
          {overrideTarget.scope === "checkout" ? <T>This checkout</T> : <T>This machine</T>}
        </Button>
      )}
    </div>
  );
}

export function SettingInheritance({
  state,
  summary,
  targets,
  environments,
  keys,
  field,
  overridingProjects = [],
  onClearOverrides,
  onSetMachineOverride,
  onResetToShared,
  machineOverrideKeysByEnvironment,
}: {
  state: SettingInheritanceState;
  summary: string;
  targets: readonly ScopedSettingsTarget[];
  environments: readonly Pick<
    EnvironmentPresentation,
    "environmentId" | "label" | "displayUrl" | "serverConfig"
  >[];
  keys: readonly (keyof ServerSettings)[];
  field?: SettingField | undefined;
  overridingProjects?: readonly SettingOverridingProject[];
  onClearOverrides?: (entries: readonly ProjectOverrideEntry[]) => void;
  onSetMachineOverride?: (
    environmentId: EnvironmentId,
    key: keyof ServerSettings,
    target?: MachineOverrideTarget,
  ) => Promise<void> | void;
  onResetToShared?: (
    environmentId: EnvironmentId,
    key: keyof ServerSettings,
    target?: MachineOverrideTarget,
  ) => Promise<void> | void;
  machineOverrideKeysByEnvironment?: ReadonlyMap<EnvironmentId, ReadonlySet<string>>;
}) {
  const messages = useMessages();
  const gt = useGT();
  const scopeContext = useOptionalSettingsScope();
  const providersByEnvironment = useEnvironmentProviders();
  const syncEnvIds = environments
    .filter((environment) => offersProfileSync(environment.serverConfig))
    .map((environment) => environment.environmentId);
  const projectSyncEnvIds = targets.some((target) => target.projectId !== null)
    ? syncEnvIds.filter((environmentId) =>
        targets.some(
          (target) => target.environmentId === environmentId && target.projectId !== null,
        ),
      )
    : [];
  const profileIdMap = useAtomValue(profileSyncEnvironment.environmentProfileIdMapAtom(syncEnvIds));
  const machineOverridesLists = useAtomValue(
    profileSyncMachineOverridesListAtom(environmentIdsKey(syncEnvIds)),
  );
  const repoBindingsLists = useAtomValue(
    repoBindingsListAtom(environmentIdsKey(projectSyncEnvIds)),
  );
  const key = keys[0];
  if (!key || targets.length === 0) return null;
  const hasMultipleEnvironments = new Set(targets.map((target) => target.environmentId)).size > 1;
  const overrideSummary =
    overridingProjects.length > 0
      ? gt`${{ summary }} · ${plural(
          { count: overridingProjects.length },
          {
            one: part`${{ count: overridingProjects.length }} project override`,
            other: part`${{ count: overridingProjects.length }} project overrides`,
          },
        )}`
      : summary;
  const chains = targets.flatMap((target) => {
    const environment = environments.find(
      (candidate) => candidate.environmentId === target.environmentId,
    );
    if (!environment?.serverConfig) return [];
    const labels = settingsScopeEnvironmentLabels(environment, environments);
    const path = scopeContext?.scope.members.find(
      (member) => member.environmentId === target.environmentId && member.id === target.projectId,
    )?.workspaceRoot;
    const secondary = [labels.secondary, path?.split(/[\\/]/).filter(Boolean).slice(-2).join("/")]
      .filter(Boolean)
      .join(" · ");
    const syncIndex = syncEnvIds.indexOf(target.environmentId);
    const profileId =
      profileIdMap instanceof Map && profileIdMap.has(target.environmentId)
        ? (profileIdMap.get(target.environmentId) ?? null)
        : (environment.serverConfig.profileId ?? null);
    const profileActive = profileId !== null;
    const overrideResult = syncIndex >= 0 ? machineOverridesLists[syncIndex] : undefined;
    const overridesFromQuery =
      overrideResult !== undefined
        ? AsyncResult.getOrElse(overrideResult, () => null)?.overrides
        : undefined;
    const explicitOverrideSet = machineOverrideKeysByEnvironment?.get(target.environmentId);
    const machineOverrideNs = SETTINGS_EXEC_OVERRIDE_KEYS.has(key) ? "settings-exec" : "settings";
    const machineOverridden =
      explicitOverrideSet !== undefined
        ? explicitOverrideSet.has(String(key)) ||
          explicitOverrideSet.has(`${machineOverrideNs}/${String(key)}`)
        : (overridesFromQuery?.some(
            (record) => record.ns === machineOverrideNs && record.key === String(key),
          ) ?? false);
    const repoSyncIndex = projectSyncEnvIds.indexOf(target.environmentId);
    const repoBindingsResult = repoSyncIndex >= 0 ? repoBindingsLists[repoSyncIndex] : undefined;
    const repoBindings =
      repoBindingsResult !== undefined
        ? AsyncResult.getOrElse(repoBindingsResult, () => null)?.bindings
        : undefined;
    const boundRecord =
      target.projectId !== null
        ? repoBindings?.find(
            (record) =>
              record.projectId === target.projectId &&
              record.repoScopeKey !== null &&
              record.boundVia !== "unlinked",
          )
        : undefined;
    const boundRepoKey = boundRecord?.repoScopeKey ?? null;
    const overrideTarget = resolveMachineOverrideTarget(key, target.projectId, boundRepoKey);
    const checkoutOverridden =
      boundRepoKey !== null && overrideTarget?.scope === "checkout"
        ? explicitOverrideSet !== undefined
          ? explicitOverrideSet.has(`${overrideTarget.ns}/${overrideTarget.key}`) ||
            (overrideTarget.ns === "repo-settings" &&
              explicitOverrideSet.has(`repo-settings/${boundRepoKey}/${String(key)}`))
          : (overridesFromQuery?.some((record) =>
              overrideTarget.ns === "repo-exec"
                ? record.ns === "repo-exec" && record.key === overrideTarget.key
                : record.ns === "repo-settings" &&
                  (record.key === boundRepoKey || record.key === `${boundRepoKey}/${String(key)}`),
            ) ?? false)
        : false;
    const activeOverridden =
      overrideTarget?.scope === "checkout" ? checkoutOverridden : machineOverridden;
    const managedPolicy = environment.serverConfig.managedPolicy;
    const managedLocked = settingFieldPaths(String(key), field).some((path) =>
      isManagedSettingPath(managedPolicy, path),
    );
    const wholeKeyManagedLocked = isManagedSettingPath(managedPolicy, String(key));
    const syncContext: SettingInheritanceSyncContext | undefined =
      profileActive || managedLocked
        ? {
            profileActive,
            machineOverridden,
            sharedRepoActive: profileActive && boundRepoKey !== null,
            ...(boundRepoKey !== null ? { sharedRepoLabel: boundRepoKey } : {}),
            checkoutOverridden,
            managedLocked,
            ...(managedPolicy?.organization
              ? { managedOrganization: managedPolicy.organization }
              : {}),
          }
        : undefined;
    const layers = settingInheritanceLayers(
      target,
      environment.serverConfig.settings,
      key,
      messages,
      syncContext,
      field,
    );
    const winningLayer = layers.find((layer) => layer.effective);
    const tierLabel =
      winningLayer?.key === "shared-repo"
        ? gt`Shared repo`
        : winningLayer?.key === "shared-profile"
          ? gt`Shared profile`
          : (winningLayer?.label ?? gt`Shared profile`);
    const modelNotice = resolveUnavailableModelNotice({
      key,
      value: settingValueForLayer(target.settings, key),
      settings: environment.serverConfig.settings,
      providers: providersByEnvironment.get(target.environmentId),
      tierLabel,
      resolve: messages,
    });
    return [
      {
        id: `${target.environmentId}:${target.projectId ?? ""}`,
        target,
        label: [labels.primary, secondary].filter(Boolean).join(" · "),
        machineLabel: [labels.primary, labels.secondary].filter(Boolean).join(" · "),
        overrides: environment.serverConfig.settings.projectSettingsOverrides,
        machine: resolveEnvironmentMachineKind(environment.serverConfig),
        layers,
        winningLayer,
        profileActive,
        machineOverridden,
        activeOverridden,
        overrideTarget,
        canOverrideLocally: profileActive && !wholeKeyManagedLocked && overrideTarget !== null,
        modelNotice,
        resolution: {
          winner: winningLayer?.key,
          layers: layers.map(({ key: layerKey, value }) => [layerKey, value]),
          settings: keys.map((settingKey) =>
            pickSettingField(settingValueForLayer(target.settings, settingKey), field),
          ),
        },
      },
    ];
  });
  const primary =
    chains.find(
      ({ target }) =>
        target.environmentId === scopeContext?.target?.environmentId &&
        target.projectId === scopeContext?.target?.projectId,
    ) ?? chains[0];
  const machineLabelFor = (environmentId: string) =>
    chains.find((entry) => entry.target.environmentId === environmentId)?.machineLabel ?? "";
  const groups: (typeof chains)[] = [];
  for (const chain of hasMultipleEnvironments && primary
    ? [primary, ...chains.filter((entry) => entry !== primary)]
    : chains) {
    const group =
      hasMultipleEnvironments &&
      groups.find(([first]) => first && Equal.equals(first.resolution, chain.resolution));
    if (group) group.push(chain);
    else groups.push([chain]);
  }
  return (
    <Popover>
      <SharedTooltipTrigger
        render={
          <PopoverTrigger
            render={
              <Button
                size="icon-micro"
                variant="ghost-muted"
                aria-label={gt`${{ overrideSummary }}. Show where this value comes from`}
              />
            }
          />
        }
        label={overrideSummary}
      >
        <LayersIcon
          className={cn(
            "size-3",
            state === "overridden" && "text-primary",
            state === "mixed" && "text-warning",
          )}
        />
      </SharedTooltipTrigger>
      <PopoverPopup align="start" width="md" padding="none">
        <div className="divide-y divide-border">
          {groups.map((members) => {
            const first = members[0];
            if (!first) return null;
            const { id, target, machine, layers, winningLayer, profileActive, modelNotice } = first;
            const overrideableMembers = members.filter((member) => member.canOverrideLocally);
            const chain = (
              <ol role="list" className="text-sm">
                {layers.map((layer) => (
                  <li
                    key={layer.key}
                    className={cn(
                      "grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 rounded-md px-2 py-1",
                      layer.effective && "bg-row-selected",
                    )}
                  >
                    <span
                      className={cn(
                        "min-w-0 truncate",
                        layer.effective ? "font-medium text-foreground" : "text-muted-foreground",
                      )}
                    >
                      {layer.key === "environment" && !profileActive
                        ? gt`Environment`
                        : layer.label}
                    </span>
                    <span
                      className={cn(
                        "flex items-center gap-1.5 tabular-nums",
                        layer.effective ? "text-foreground" : "text-muted-foreground",
                      )}
                    >
                      <span className="max-w-32 truncate">{layer.value}</span>
                      {layer.effective ? (
                        <CheckIcon aria-hidden className="size-3.5 shrink-0 text-primary" />
                      ) : (
                        <span aria-hidden className="size-3.5 shrink-0" />
                      )}
                    </span>
                  </li>
                ))}
              </ol>
            );
            return (
              <section key={id} className="px-3 py-2.5">
                {!hasMultipleEnvironments ? (
                  <h4 className="flex items-center gap-1.5 pb-1.5 text-xs font-medium text-muted-foreground">
                    <EnvironmentMachineIcon
                      aria-hidden
                      kind={machine}
                      className="size-3.5 shrink-0"
                    />
                    <span className="min-w-0 truncate">{target.label}</span>
                  </h4>
                ) : null}
                {hasMultipleEnvironments && groups.length > 1 ? (
                  <Collapsible>
                    <CollapsibleTrigger
                      render={
                        <Button
                          variant="ghost"
                          size="sm-multiline"
                          className="w-full justify-start text-left"
                        />
                      }
                    >
                      <span className="flex w-full min-w-0 flex-col">
                        <span className="flex min-w-0 items-center gap-2">
                          <span className="min-w-0 flex-1 truncate text-sm text-foreground tabular-nums">
                            {winningLayer?.value}
                          </span>
                          <span className="text-xs text-muted-foreground">
                            {winningLayer?.key === "environment" && !profileActive
                              ? gt`Environment`
                              : winningLayer?.label}
                          </span>
                          <ChevronRightIcon
                            aria-hidden
                            className="size-3 shrink-0 text-muted-foreground [[data-panel-open]_&]:rotate-90"
                          />
                        </span>
                        <span className="flex min-w-0 flex-col gap-0.5 text-xs text-muted-foreground">
                          {members.map((member) => (
                            <span
                              key={member.id}
                              className="flex min-w-0 max-w-full items-center gap-1"
                            >
                              <EnvironmentMachineIcon
                                aria-hidden
                                kind={member.machine}
                                className="size-3 shrink-0"
                              />
                              <span className="truncate">{member.label}</span>
                            </span>
                          ))}
                        </span>
                      </span>
                    </CollapsibleTrigger>
                    <CollapsiblePanel>
                      <div className="pt-1.5">{chain}</div>
                    </CollapsiblePanel>
                  </Collapsible>
                ) : (
                  <>
                    {chain}
                    {hasMultipleEnvironments ? (
                      <p className="px-2 pt-1.5 text-xs text-muted-foreground">
                        <T>Same on all machines</T>
                      </p>
                    ) : null}
                  </>
                )}
                {modelNotice ? (
                  <p
                    role="status"
                    className="mt-2 flex items-start gap-1.5 rounded-md bg-warning/8 px-2 py-1.5 text-xs text-warning-foreground"
                  >
                    <TriangleAlertIcon aria-hidden className="mt-0.5 size-3.5 shrink-0" />
                    <span>{modelNotice}</span>
                  </p>
                ) : null}
                {overrideableMembers.map((member) =>
                  member.overrideTarget ? (
                    <MachineOverrideControls
                      key={member.id}
                      environmentId={member.target.environmentId}
                      settingKey={key}
                      overrideTarget={member.overrideTarget}
                      overridden={member.activeOverridden}
                      machineLabel={members.length > 1 ? member.machineLabel : undefined}
                      {...(onSetMachineOverride ? { onSetMachineOverride } : {})}
                      {...(onResetToShared ? { onResetToShared } : {})}
                    />
                  ) : null,
                )}
                {(() => {
                  const overriding = overridingProjects.filter((project) =>
                    members.some((member) => member.target.environmentId === project.environmentId),
                  );
                  if (overriding.length === 0) return null;
                  const foldOverrides = hasMultipleEnvironments && overriding.length > 3;
                  const header = (
                    <div className="flex items-center justify-between gap-3 px-2 text-xs text-muted-foreground">
                      {foldOverrides ? (
                        <CollapsibleTrigger render={<InlineButton tone="muted" />}>
                          <ChevronRightIcon
                            aria-hidden
                            className="size-3 [[data-panel-open]_&]:rotate-90"
                          />
                          <T>Overridden by</T>
                        </CollapsibleTrigger>
                      ) : (
                        <span>
                          <T>Overridden by</T>
                        </span>
                      )}
                      {onClearOverrides ? (
                        <InlineButton onClick={() => onClearOverrides(overriding)}>
                          {overriding.length === 1 ? gt`Reset it` : gt`Reset all`}
                        </InlineButton>
                      ) : null}
                    </div>
                  );
                  const projects = (
                    <ul
                      role="list"
                      className={cn("mt-0.5 text-sm", foldOverrides && "max-h-48 overflow-y-auto")}
                    >
                      {overriding.map((project) => (
                        <li
                          key={`${project.environmentId}:${project.projectId}`}
                          className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 px-2 py-1"
                        >
                          <span className="flex min-w-0 flex-col items-start">
                            <InlineButton
                              className="min-w-0 max-w-full justify-start"
                              onClick={project.open}
                            >
                              <span className="truncate">{project.label}</span>
                            </InlineButton>
                            {hasMultipleEnvironments ? (
                              <span className="max-w-full truncate text-xs text-muted-foreground">
                                {machineLabelFor(project.environmentId)}
                              </span>
                            ) : null}
                          </span>
                          <span className="max-w-32 truncate text-muted-foreground tabular-nums">
                            {isProjectScopedSettingKey(key)
                              ? formatValue(
                                  key,
                                  pickSettingField(
                                    members.find(
                                      (member) =>
                                        member.target.environmentId === project.environmentId,
                                    )?.overrides[project.projectId]?.[key],
                                    field,
                                  ),
                                  messages,
                                )
                              : null}
                          </span>
                        </li>
                      ))}
                    </ul>
                  );
                  return (
                    <div className="mt-2 border-t border-border pt-2">
                      {foldOverrides ? (
                        <Collapsible>
                          {header}
                          <CollapsiblePanel>{projects}</CollapsiblePanel>
                        </Collapsible>
                      ) : (
                        <>
                          {header}
                          {projects}
                        </>
                      )}
                    </div>
                  );
                })()}
              </section>
            );
          })}
        </div>
      </PopoverPopup>
    </Popover>
  );
}
