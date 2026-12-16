import { useAtomValue } from "@effect/atom-react";
import {
  environmentAtomList,
  environmentIdsKey,
} from "@onicode/client-runtime/state/environment-atom-list";
import { machineOverrideMatchesServerSettingKey } from "@onicode/client-runtime/state/profileSyncHealth";
import { AsyncResult } from "effect/reactivity";
import { SettingsGroup } from "./SettingsGroup";
import {
  AuthSettingsWriteScope,
  clientPrefScopeForKey,
  type EnvironmentId,
  isManagedSettingPath,
  SERVER_SETTINGS_SYNC,
  type ServerSettings,
} from "@onicode/contracts";
import {
  useEnvironmentProviders,
  usePrimaryEnvironmentId,
  usePrimaryEnvironment,
} from "../../state/environments";
import { clientDeviceOverridesAtom, resetClientPrefToShared } from "../../state/clientPrefsSync";
import {
  profileSyncEnvironment,
  profileSyncMachineOverridesListAtom,
} from "../../state/profileSync";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsScopeGlyph, type SettingsScopeGlyphKind } from "./SettingsScopeGlyph";
import { textDirection } from "../../textDirection";
import { useEnvironmentScope, useEnvironmentsWithScope } from "../../state/session";
import { useManagedPolicy } from "../../state/managedPolicy";
import { PRIMARY_SETTINGS_UNAVAILABLE_MESSAGE } from "~/hooks/useSettings";
import { InfoIcon, Undo2Icon } from "~/icons";
import { useGT, useMessages } from "gt-react";
import { useLocation, useNavigate } from "@tanstack/react-router";
import {
  createContext,
  type ComponentPropsWithoutRef,
  type ReactNode,
  useContext,
  useId,
  useState,
} from "react";

import { cn } from "../../lib/utils";
import { WorkspacePageContainer, type WorkspacePageWidth } from "../WorkspacePageContainer";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { useOptionalSettingsScope } from "./SettingsScopeContext";
import { SettingsScopeSentence } from "./SettingsScopeSentence";
import {
  isProjectScopedSettingKey,
  listProjectOverrides,
  type ProjectOverrideEntry,
  scopedSettingFieldSource,
  scopedSettingsAreMixed,
  type SettingField,
  settingFieldPaths,
} from "./scopedSettings";
import { useClearProjectOverrides, useClearScopedSettings } from "./useScopedSettings";
import {
  isEnvironmentSettingCustomized,
  resolveUnavailableModelNotice,
  SettingInheritance,
  type SettingInheritanceState,
  type SettingOverridingProject,
} from "./SettingInheritance";

const EMPTY_SETTING_KEYS: readonly (keyof ServerSettings)[] = [];
const canResetToSharedListAtom = environmentAtomList(
  "settings-layout:can-reset-to-shared",
  (environmentId) => profileSyncEnvironment.resetToShared.permissionAtom(environmentId),
);
const EMPTY_MANAGED_PATHS: readonly string[] = [];

declare module "@tanstack/react-router" {
  interface HistoryState {
    settingsTargetHighlight?: boolean;
  }
}

interface SettingsSearchTargetContextValue {
  readonly targetId: string | null;
  readonly highlightTarget: boolean;
  readonly onTargetHandled: () => void;
}

const noop = () => undefined;
const SettingsSearchTargetContext = createContext<SettingsSearchTargetContextValue>({
  targetId: null,
  highlightTarget: true,
  onTargetHandled: noop,
});

function SettingsSearchTargetProvider({
  targetId,
  highlightTarget = true,
  onTargetHandled = noop,
  children,
}: {
  targetId: string | null;
  highlightTarget?: boolean;
  onTargetHandled?: () => void;
  children: ReactNode;
}) {
  const value = { targetId, highlightTarget, onTargetHandled };
  return <SettingsSearchTargetContext value={value}>{children}</SettingsSearchTargetContext>;
}

let pendingTargetScroll: AbortController | undefined;

function scrollAndFocusSettingsTarget(target: HTMLElement, highlight = true): void {
  pendingTargetScroll?.abort();
  const prefersReducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const markedScrollTarget =
    typeof target.querySelector === "function"
      ? target.querySelector<HTMLElement>(":scope > [data-settings-scroll-target]")
      : null;
  const scrollTarget =
    markedScrollTarget ??
    (target.tagName === "SECTION" && target.firstElementChild
      ? (target.firstElementChild as HTMLElement)
      : target);

  const scroll = () =>
    scrollTarget.scrollIntoView({
      behavior: prefersReducedMotion ? "auto" : "smooth",
      block: "center",
    });
  scroll();
  const panel = target.parentElement?.closest<HTMLElement>(
    '[data-slot="collapsible-panel"][data-open]',
  );
  const heightTransition = () =>
    panel
      ?.getAnimations()
      .find(
        (animation) =>
          animation instanceof CSSTransition && animation.transitionProperty === "height",
      );
  if (panel && (panel.hasAttribute("data-starting-style") || heightTransition())) {
    const controller = new AbortController();
    pendingTargetScroll = controller;
    const { signal } = controller;
    const finishScroll = () => {
      if (signal.aborted) return;
      controller.abort();
      if (
        panel.hasAttribute("data-open") &&
        target.isConnected &&
        document.activeElement === target
      ) {
        scroll();
      }
    };
    const waitForHeight = () => {
      const transition = heightTransition();
      if (transition) {
        void transition.finished.then(finishScroll, () => controller.abort());
      } else {
        finishScroll();
      }
    };
    // Base UI clears the starting style before the height transition finishes.
    if (panel.hasAttribute("data-starting-style")) {
      const observer = new MutationObserver(() => {
        if (!panel.hasAttribute("data-starting-style")) {
          observer.disconnect();
          waitForHeight();
        }
      });
      observer.observe(panel, { attributes: true, attributeFilter: ["data-starting-style"] });
      signal.addEventListener("abort", () => observer.disconnect(), { once: true });
    } else {
      waitForHeight();
    }
    target.addEventListener("blur", () => controller.abort(), { once: true, signal });
  }
  target.focus({ preventScroll: true });
  target.classList.remove("settings-search-target-pulse");
  if (!highlight || prefersReducedMotion) return;
  void target.offsetWidth;
  target.classList.add("settings-search-target-pulse");
  target.addEventListener("blur", () => target.classList.remove("settings-search-target-pulse"), {
    once: true,
  });
}

export function useSettingsSearchTargetId(): string | null {
  return useContext(SettingsSearchTargetContext).targetId;
}

export function useSettingsSearchTarget<T extends HTMLElement>(id: string | undefined) {
  const { targetId, highlightTarget, onTargetHandled } = useContext(SettingsSearchTargetContext);
  const isSearchTarget = id !== undefined && id === targetId;
  const targetRef = (target: T | null) => {
    if (target && isSearchTarget) {
      scrollAndFocusSettingsTarget(target, highlightTarget);
      onTargetHandled();
    }
  };

  return targetRef;
}

export function SettingsSearchTarget({
  children,
  // `searchableSetting` names the target for search; as an HTML title it shows a native tooltip.
  title: _searchTitle,
  ...targetProps
}: ComponentPropsWithoutRef<"div">) {
  const targetRef = useSettingsSearchTarget<HTMLDivElement>(targetProps.id);
  return (
    <div {...targetProps} ref={targetRef} tabIndex={targetProps.id ? -1 : targetProps.tabIndex}>
      {children}
    </div>
  );
}

// Settings pickers reuse composer controls but match the bordered selects beside them.
export const SETTINGS_PICKER_TRIGGER_CLASSNAME =
  "min-w-0 max-w-none shrink-0 border-input bg-card font-normal text-foreground shadow-[inset_0_1px_var(--highlight-top),var(--plate-shadow)] hover:bg-card-hover [&_svg[data-composer-control-chevron]]:stroke-[1.75] [&_svg[data-composer-control-chevron]]:opacity-70";

export function PolicyTooltip({ children }: { readonly children: string }) {
  const gt = useGT();
  return (
    <Tooltip>
      <TooltipTrigger
        delay={200}
        render={
          <Button
            size="icon-micro"
            variant="ghost-muted"
            aria-label={gt`Background policy details`}
          >
            <InfoIcon className="size-3.5" />
          </Button>
        }
      />
      <TooltipPopup side="top">{children}</TooltipPopup>
    </Tooltip>
  );
}

export function SettingsSection({
  title,
  hideTitle = false,
  icon,
  titleAction,
  headerAction,
  description,
  variant = "grouped",
  children,
  className,
  ...sectionProps
}: Omit<ComponentPropsWithoutRef<"section">, "title"> & {
  title: ReactNode;
  hideTitle?: boolean;
  icon?: ReactNode;
  titleAction?: ReactNode;
  headerAction?: ReactNode;
  /** A line under the title on what the section is for, when its rows don't say. */
  description?: ReactNode;
  variant?: "grouped" | "plain";
  children: ReactNode;
}) {
  const targetRef = useSettingsSearchTarget<HTMLElement>(sectionProps.id);

  return (
    <section
      {...sectionProps}
      ref={targetRef}
      tabIndex={sectionProps.id ? -1 : sectionProps.tabIndex}
      className={cn(!hideTitle && "space-y-3", className)}
    >
      {hideTitle ? (
        <h2 className="sr-only">{title}</h2>
      ) : (
        <div
          data-settings-scroll-target
          // Flush with the card below; inside the provider detail card it takes a row's inset.
          className="flex min-h-7 flex-wrap items-start justify-between gap-x-4 gap-y-1 in-[[data-provider-detail]]:px-4"
        >
          <div className="flex min-w-0 items-center gap-1">
            <h2 className="flex min-h-7 items-center gap-2 text-sm font-medium tracking-tight text-foreground">
              {icon}
              <span dir={typeof title === "string" ? textDirection(title) : undefined}>
                {title}
              </span>
            </h2>
            {titleAction}
          </div>
          {headerAction ? (
            <div className="flex min-h-7 min-w-7 items-center justify-end">{headerAction}</div>
          ) : null}
          {description ? (
            <p className="w-full text-xs text-muted-foreground">{description}</p>
          ) : null}
        </div>
      )}
      <SettingsGroup data-settings-scroll-target={hideTitle ? "" : undefined} variant={variant}>
        {children}
      </SettingsGroup>
    </section>
  );
}

export function SettingsUnavailableGroup({
  children,
  message,
}: {
  children: ReactNode;
  message?: ReactNode;
}) {
  if (message === undefined) return children;

  return (
    <div className="bg-muted py-1.5">
      <div className="flex items-start gap-2 px-3 py-2 text-xs leading-relaxed text-muted-foreground sm:px-4">
        <InfoIcon className="mt-0.5 size-3.5 shrink-0 text-warning" />
        <p>{message}</p>
      </div>
      <div className="[&_h3]:opacity-55 [&_p]:opacity-55">{children}</div>
    </div>
  );
}

function projectOverrides(
  context: ReturnType<typeof useOptionalSettingsScope>,
  scopedKeys: ReadonlyArray<keyof ServerSettings>,
  field: SettingField | undefined,
): SettingOverridingProject[] {
  if (context === null || scopedKeys.length === 0) return [];
  return listProjectOverrides(context.connectedEnvironments, scopedKeys, field).flatMap((entry) => {
    const group = context.groups.find((candidate) =>
      candidate.memberProjects.some(
        (member) => member.environmentId === entry.environmentId && member.id === entry.projectId,
      ),
    );
    if (!group) return [];
    return [
      {
        ...entry,
        label: group.displayName,
        open: () =>
          context.selectScope({
            project: group.projectKey,
            ...(context.search.machine ? { machine: context.search.machine } : {}),
          }),
      },
    ];
  });
}

export function SettingsRow({
  title,
  description,
  status,
  resetAction,
  onResetOverride,
  control,
  serverScoped = false,
  devicePreference = false,
  clientPrefKey,
  settingKeys = EMPTY_SETTING_KEYS,
  managedPaths = EMPTY_MANAGED_PATHS,
  settingField,
  mixed: mixedOverride,
  managed,
  children,
  className,
  ...rowProps
}: Omit<ComponentPropsWithoutRef<"div">, "title"> & {
  title: ReactNode;
  description?: ReactNode;
  status?: ReactNode;
  resetAction?: ReactNode;
  onResetOverride?: () => void;
  control?: ReactNode;
  serverScoped?: boolean;
  /** Saved on this device, so a project cannot override it and the row is read-only there. */
  devicePreference?: boolean;
  /** Optional `CLIENT_PREF_REGISTRY` key when this row edits a client preference. */
  clientPrefKey?: string;
  settingKeys?: readonly (keyof ServerSettings)[];
  /** Dot paths inside a setting, such as `storageCleanup.logsAfterDays`, an administrator can lock. */
  managedPaths?: readonly string[];
  /** The fields of an object setting this row edits, shown in the value source popover. */
  settingField?: SettingField;
  mixed?: boolean;
  /** Why an administrator's policy turns this row's control off, from the contract's denial helpers. */
  managed?: string | undefined;
  children?: ReactNode;
}) {
  const gt = useGT();
  const targetRef = useSettingsSearchTarget<HTMLDivElement>(rowProps.id);
  const titleId = useId();
  const messages = useMessages();
  const providersByEnvironment = useEnvironmentProviders();
  const {
    reason: inertReason,
    unavailable,
    writable,
    context,
    isProjectScope,
    scopedKeys,
    wholeScopedKeyManaged,
  } = useSettingsControlLock({
    serverScoped,
    devicePreference,
    settingKeys,
    managedPaths,
    settingField,
    managed,
  });
  const clearOverrides = useClearScopedSettings();
  const clearProjectOverrides = useClearProjectOverrides();
  const mixed =
    mixedOverride ?? (context !== null && scopedSettingsAreMixed(context.targets, settingKeys));
  const environmentSettingsById = new Map(
    (context?.connectedEnvironments ?? []).flatMap((environment) =>
      environment.serverConfig
        ? [[environment.environmentId, environment.serverConfig.settings] as const]
        : [],
    ),
  );
  const source =
    context && isProjectScope
      ? scopedSettingFieldSource(context.targets, scopedKeys, environmentSettingsById, settingField)
      : null;
  const inheritedFrom =
    source === "environment" && context?.scope.environmentIds.length === 1
      ? (context.environments.find(
          (environment) => environment.environmentId === context.scope.environmentIds[0],
        )?.label ?? null)
      : null;
  const overridingProjects = isProjectScope
    ? []
    : projectOverrides(context, scopedKeys, settingField);
  const renderedReset = !writable ? null : isProjectScope && scopedKeys.length > 0 ? (
    (onResetOverride !== undefined || !wholeScopedKeyManaged) &&
    (source === "project" || source === "mixed") ? (
      <SettingResetButton
        ariaLabel={
          typeof title === "string"
            ? gt`Reset ${{ title }} to default`
            : gt`Reset override to default`
        }
        tooltip={gt`Reset to inherited value`}
        onClick={() =>
          onResetOverride ? onResetOverride() : clearOverrides(scopedKeys, settingField)
        }
      />
    ) : null
  ) : (
    resetAction
  );
  const renderedControl =
    inertReason !== undefined && control ? (
      <SettingsInertControl
        reason={inertReason}
        labelledBy={titleId}
        className="w-full @min-[32rem]/settings-row:w-auto"
      >
        {control}
      </SettingsInertControl>
    ) : (
      control
    );
  const customized =
    context !== null &&
    settingKeys.some((key) =>
      context.targets.some((candidate) => {
        const environmentSettings = environmentSettingsById.get(candidate.environmentId);
        return (
          environmentSettings !== undefined &&
          isEnvironmentSettingCustomized(environmentSettings, key, settingField)
        );
      }),
    );
  const inheritance: { state: SettingInheritanceState; summary: string } = mixed
    ? { state: "mixed", summary: gt`Mixed across selected environments` }
    : source === "project"
      ? { state: "overridden", summary: gt`Overridden for this project` }
      : source === "onicode.json"
        ? { state: "inherited", summary: gt`Inherited from the repository's onicode.json` }
        : source === "environment" && scopedKeys.length > 0
          ? {
              state: "inherited",
              summary:
                inheritedFrom === null
                  ? gt`Inherited from environment`
                  : gt`Inherited from ${{ environment: inheritedFrom }}`,
            }
          : customized
            ? { state: "environment", summary: gt`Set on the environment` }
            : { state: "default", summary: gt`Built-in default` };
  const syncEnvIds =
    context && serverScoped && settingKeys.length > 0
      ? context.targets
          .filter((target) => target.projectId === null)
          .map((target) => target.environmentId)
      : [];
  const hasJoinedSyncProfile =
    context?.connectedEnvironments.some(
      (env) => env.serverConfig !== null && env.serverConfig.profileId != null,
    ) ?? false;
  const syncEnvIdsKey = environmentIdsKey(syncEnvIds);
  const machineOverridesResults = useAtomValue(profileSyncMachineOverridesListAtom(syncEnvIdsKey));
  const resetToSharedPermissions = useAtomValue(canResetToSharedListAtom(syncEnvIdsKey));
  const clientDeviceOverrides = useAtomValue(clientDeviceOverridesAtom);
  const resetServerOverrideCommand = useAtomCommand(profileSyncEnvironment.resetToShared, {
    reportFailure: false,
  });
  const [resettingSyncScope, setResettingSyncScope] = useState(false);

  const matchedMachineOverrides: Array<{
    readonly environmentId: EnvironmentId;
    readonly ns: string;
    readonly key: string;
    readonly permitted: boolean;
  }> = [];
  if (settingKeys.length > 0) {
    for (let idx = 0; idx < syncEnvIds.length; idx += 1) {
      const envId = syncEnvIds[idx]!;
      const overrideResult = machineOverridesResults[idx];
      const overrides = overrideResult
        ? AsyncResult.getOrElse(overrideResult, () => null)?.overrides
        : null;
      if (!overrides) continue;
      const permitted = resetToSharedPermissions[idx] === true;
      for (const record of overrides) {
        if (
          settingKeys.some((key) => machineOverrideMatchesServerSettingKey(record, String(key)))
        ) {
          matchedMachineOverrides.push({
            environmentId: envId,
            ns: record.ns,
            key: record.key,
            permitted,
          });
        }
      }
    }
  }
  const hasMachineOverrideForRow = matchedMachineOverrides.length > 0;
  const canResetMatchedMachineOverrides =
    matchedMachineOverrides.length > 0 && matchedMachineOverrides.every((entry) => entry.permitted);
  const scopeGlyphKind: SettingsScopeGlyphKind | null = (() => {
    if (!hasJoinedSyncProfile) return null;
    if (settingKeys.length > 0) {
      if (hasMachineOverrideForRow) return "machine-override";
      const rules = settingKeys
        .filter((key) => Object.hasOwn(SERVER_SETTINGS_SYNC, key))
        .map((key) => SERVER_SETTINGS_SYNC[key]);
      if (rules.length === 0) return null;
      if (rules.every((rule) => rule === "local" || rule === "legacy")) return "local";
      if (rules.some((rule) => rule === "approval")) return "approval";
      return "synced";
    }
    if (clientPrefKey !== undefined) {
      if (clientDeviceOverrides.has(clientPrefKey)) return "device-override";
      const prefScope = clientPrefScopeForKey(clientPrefKey);
      if (prefScope === "shared") return "synced";
      if (prefScope === "seed-once") return "seed-once";
      if (prefScope === "most-private-wins") return "most-private";
      return "local";
    }
    return null;
  })();

  const handleResetSyncScope =
    scopeGlyphKind === "device-override" && clientPrefKey !== undefined
      ? () => {
          setResettingSyncScope(true);
          void resetClientPrefToShared(clientPrefKey)
            .then((ok) => {
              if (!ok) {
                toastManager.add({
                  type: "error",
                  title: gt`Could not reset preference to shared profile`,
                });
              }
            })
            .finally(() => setResettingSyncScope(false));
        }
      : scopeGlyphKind === "machine-override" && canResetMatchedMachineOverrides
        ? () => {
            setResettingSyncScope(true);
            void Promise.all(
              matchedMachineOverrides.map((entry) =>
                resetServerOverrideCommand({
                  environmentId: entry.environmentId,
                  input: { ns: entry.ns, key: entry.key },
                }),
              ),
            )
              .then((results) => {
                if (results.some((res) => res._tag !== "Success")) {
                  toastManager.add({
                    type: "error",
                    title: gt`Could not reset machine override to shared profile`,
                  });
                }
              })
              .finally(() => setResettingSyncScope(false));
          }
        : undefined;
  const renderedInheritance =
    context && serverScoped && settingKeys.length > 0 ? (
      <SettingInheritance
        state={inheritance.state}
        summary={inheritance.summary}
        targets={context.targets}
        environments={context.connectedEnvironments}
        keys={settingKeys}
        field={settingField}
        overridingProjects={overridingProjects}
        {...(writable
          ? {
              onClearOverrides: (entries: readonly ProjectOverrideEntry[]) =>
                clearProjectOverrides(entries, scopedKeys, settingField),
            }
          : {})}
      />
    ) : null;
  const modelFallbackNotices =
    context && serverScoped
      ? settingKeys.flatMap((settingKey) =>
          context.targets.flatMap((target) => {
            const envSettings = environmentSettingsById.get(target.environmentId);
            if (!envSettings) return [];
            const tierLabel = target.projectId !== null ? gt`Shared repo` : gt`Shared profile`;
            const notice = resolveUnavailableModelNotice({
              key: settingKey,
              value: target.settings[settingKey],
              settings: envSettings,
              providers: providersByEnvironment.get(target.environmentId),
              tierLabel,
              resolve: messages,
            });
            return notice ? [notice] : [];
          }),
        )
      : [];
  const uniqueModelFallbackNotice = modelFallbackNotices[0] ?? null;
  const renderedStatus =
    status || uniqueModelFallbackNotice ? (
      <>
        {status}
        {uniqueModelFallbackNotice ? (
          <p className="text-warning-foreground">{uniqueModelFallbackNotice}</p>
        ) : null}
      </>
    ) : null;

  return (
    <div
      {...rowProps}
      ref={targetRef}
      tabIndex={rowProps.tabIndex ?? -1}
      data-slot="settings-row"
      className={cn(
        "group/settings-row @container/settings-row rounded-lg px-4 aria-disabled:opacity-55 aria-disabled:[&_*]:text-muted-foreground",
        children ? "pt-4 pb-1" : "py-4",
        className,
      )}
    >
      <div className="flex flex-col gap-3 @min-[32rem]/settings-row:grid @min-[32rem]/settings-row:grid-cols-[minmax(0,1fr)_auto] @min-[32rem]/settings-row:items-center @min-[32rem]/settings-row:gap-6">
        <div className="min-w-0 flex-1 space-y-0.5">
          <div className="flex min-h-5 items-center gap-1.5">
            <h3 id={titleId} className="min-w-0 text-ui font-medium text-foreground">
              {title}
            </h3>
            {scopeGlyphKind !== null ? (
              <SettingsScopeGlyph
                kind={scopeGlyphKind}
                resetting={resettingSyncScope}
                {...(handleResetSyncScope ? { onResetToShared: handleResetSyncScope } : {})}
              />
            ) : null}
            {renderedReset ? (
              <span className="inline-flex h-5 w-5 shrink-0 items-center justify-center">
                {renderedReset}
              </span>
            ) : null}
            {renderedInheritance ? (
              <span
                className={cn(
                  "inline-flex h-5 w-5 shrink-0 items-center justify-center",
                  // Values set right here explain nothing new, so their marker waits for hover or focus.
                  (inheritance.state === "default" || inheritance.state === "environment") &&
                    overridingProjects.length === 0 &&
                    !hasMachineOverrideForRow &&
                    "opacity-0 group-hover/settings-row:opacity-100 has-focus-visible:opacity-100 has-data-popup-open:opacity-100",
                )}
              >
                {renderedInheritance}
              </span>
            ) : null}
          </div>
          {description ? (
            <p className="max-w-2xl text-pretty text-ui leading-5 text-muted-foreground">
              {description}
            </p>
          ) : null}
          {renderedStatus ? (
            <div className="pt-0.5 text-xs text-muted-foreground">{renderedStatus}</div>
          ) : null}
        </div>
        {renderedControl ? (
          <div className="flex w-full min-w-0 shrink-0 items-center gap-2 @min-[32rem]/settings-row:w-auto @min-[32rem]/settings-row:justify-end @min-[32rem]/settings-row:[&_[data-slot=select-trigger]]:min-w-40">
            {renderedControl}
          </div>
        ) : null}
      </div>
      {unavailable && children ? (
        <div inert className="opacity-55">
          {children}
        </div>
      ) : (
        children
      )}
    </div>
  );
}

/** Why a settings control can't act right now, or undefined when it can; shared with controls outside a `SettingsRow`. */
export function useSettingsControlLock({
  serverScoped = false,
  devicePreference = false,
  settingKeys = EMPTY_SETTING_KEYS,
  managedPaths = EMPTY_MANAGED_PATHS,
  settingField,
  managed,
}: {
  serverScoped?: boolean | undefined;
  devicePreference?: boolean | undefined;
  settingKeys?: readonly (keyof ServerSettings)[] | undefined;
  managedPaths?: readonly string[] | undefined;
  settingField?: SettingField | undefined;
  managed?: string | undefined;
}) {
  const gt = useGT();
  const context = useOptionalSettingsScope();
  const m = useMessages();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const primaryEnvironment = usePrimaryEnvironment();
  const primarySettingsAvailable =
    primaryEnvironment !== null && primaryEnvironment.connection.phase === "connected";
  const primaryCanWrite = useEnvironmentScope(primaryEnvironmentId, AuthSettingsWriteScope);
  const writableIds = useEnvironmentsWithScope(
    context?.connectedEnvironments ?? [],
    AuthSettingsWriteScope,
  );
  const canWriteSettings = context
    ? context.connectedEnvironments.length > 0 &&
      context.connectedEnvironments.every((target) => writableIds.has(target.environmentId))
    : primaryCanWrite;
  const primaryManagedPolicy = useManagedPolicy(primaryEnvironmentId);
  // An administrator's lock on any target wins over every other reason a control is inert.
  const lockablePaths = [
    ...settingKeys.flatMap((key) => settingFieldPaths(String(key), settingField)),
    ...managedPaths,
  ];
  const managedPolicies = context
    ? context.connectedEnvironments.map((environment) => environment.serverConfig?.managedPolicy)
    : [primaryManagedPolicy];
  const managedBy =
    lockablePaths.length === 0
      ? undefined
      : managedPolicies.find(
          (policy) =>
            policy !== undefined &&
            lockablePaths.some((path) => isManagedSettingPath(policy, path)),
        )?.organization;
  const isProjectScope =
    context !== null && (context.scope.kind === "project" || context.scope.kind === "checkout");
  const scopedKeys = settingKeys.filter(isProjectScopedSettingKey);
  const wholeScopedKeyManaged =
    scopedKeys.length > 0 &&
    managedPolicies.some(
      (policy) =>
        policy !== undefined && scopedKeys.some((key) => isManagedSettingPath(policy, key)),
    );
  const environmentWide = isProjectScope && serverScoped && scopedKeys.length === 0;
  const deviceReadOnly = isProjectScope && devicePreference;
  const unavailable =
    serverScoped &&
    (!canWriteSettings ||
      !(context ? context.connectedEnvironments.length > 0 : primarySettingsAvailable));
  const lackingPermissionMessage = () => {
    const environments = context
      ? context.connectedEnvironments
          .filter((target) => !writableIds.has(target.environmentId))
          .map((target) => target.label)
          .join(", ")
      : primaryEnvironment?.label;
    return environments
      ? gt`This connection lacks permission to change settings on ${{ environments }}.`
      : context
        ? gt`This connection lacks permission to change settings on the selected environment.`
        : gt`This connection lacks permission to change settings on the primary environment.`;
  };
  const reason =
    managed ??
    (managedBy !== undefined
      ? gt`Managed by ${{ organization: managedBy }}.`
      : unavailable
        ? !(context ? context.connectedEnvironments.length > 0 : primarySettingsAvailable)
          ? context && (context.environments.length > 0 || primarySettingsAvailable)
            ? gt`Reconnect the selected environment to change this setting.`
            : m(PRIMARY_SETTINGS_UNAVAILABLE_MESSAGE)
          : lackingPermissionMessage()
        : environmentWide
          ? gt`Environment-wide setting. Select an environment to change it.`
          : deviceReadOnly
            ? gt`Saved on this device. Select All projects to change it.`
            : undefined);
  return {
    reason,
    unavailable,
    writable:
      !unavailable &&
      !environmentWide &&
      !deviceReadOnly &&
      managedBy === undefined &&
      managed === undefined,
    context,
    canWriteSettings,
    isProjectScope,
    scopedKeys,
    wholeScopedKeyManaged,
  };
}

/** Makes a locked settings control inert and shows why on hover and keyboard focus. */
export function SettingsInertControl({
  reason,
  labelledBy,
  className,
  children,
}: {
  reason: string;
  labelledBy?: string;
  className?: string;
  children: ReactNode;
}) {
  return (
    <SharedTooltipTrigger
      render={
        <span
          tabIndex={0}
          role="group"
          aria-disabled="true"
          aria-labelledby={labelledBy}
          aria-description={reason}
          className={cn(
            "flex cursor-not-allowed items-center rounded-md outline-none focus-visible:outline-ring-inset",
            className,
          )}
        />
      }
      label={reason}
    >
      <div inert className={cn("flex items-center gap-2 opacity-55", className)}>
        {children}
      </div>
    </SharedTooltipTrigger>
  );
}

export function SettingResetButton({
  ariaLabel,
  tooltip,
  disabled = false,
  onClick,
}: {
  ariaLabel: string;
  tooltip?: string;
  disabled?: boolean;
  onClick: () => void;
}) {
  const gt = useGT();
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            size="icon-micro"
            variant="ghost-muted"
            aria-label={ariaLabel}
            disabled={disabled}
            onClick={(event) => {
              event.stopPropagation();
              // A reset usually unmounts this button. Keep focus beside the setting, or focus
              // recovery sends it to the area's default control and scrolls that into view.
              event.currentTarget.parentElement
                ?.closest<HTMLElement>("[tabindex]")
                ?.focus({ preventScroll: true });
              onClick();
            }}
          >
            <Undo2Icon className="size-3" />
          </Button>
        }
      />
      <TooltipPopup side="top">{tooltip ?? gt`Reset to default`}</TooltipPopup>
    </Tooltip>
  );
}

export function SettingsPageContainer({
  children,
  className,
  width = "readable",
  searchTargetFallbacks,
}: {
  children: ReactNode;
  className?: string;
  width?: WorkspacePageWidth;
  searchTargetFallbacks?: Readonly<Record<string, string | undefined>>;
}) {
  const navigate = useNavigate();
  const hash = useLocation({ select: (location) => location.hash });
  const highlightTarget = useLocation({
    select: (location) => location.state.settingsTargetHighlight !== false,
  });
  const targetId = hash.replace(/^#/, "") || null;
  const clearTargetHash = () => {
    void navigate({
      hash: "",
      replace: true,
      resetScroll: false,
      hashScrollIntoView: false,
      state: { settingsTargetHighlight: true },
    });
  };

  return (
    <SettingsSearchTargetProvider
      targetId={targetId === null ? null : (searchTargetFallbacks?.[targetId] ?? targetId)}
      highlightTarget={highlightTarget}
      onTargetHandled={clearTargetHash}
    >
      <div
        className="topbar-scroll-fade scrollbar-gutter-both flex-1 overflow-y-auto"
        data-settings-page-scroll
      >
        <WorkspacePageContainer
          width={width}
          className={cn("gap-10", width === "readable" && "max-w-3xl", className)}
        >
          <SettingsScopeSentence />
          {children}
        </WorkspacePageContainer>
      </div>
    </SettingsSearchTargetProvider>
  );
}

export function scrollToSettingsTarget(
  targetId: string,
  { highlight = true }: { readonly highlight?: boolean } = {},
): boolean {
  const target = document.getElementById(targetId);
  if (!target) return false;
  scrollAndFocusSettingsTarget(target, highlight);
  return true;
}
